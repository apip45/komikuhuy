#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Bulk Provider Recovery CLI
 * ===========================================
 *
 * Replaces/recovers all comics belonging to a problematic provider (--from)
 * using a healthy target provider (--to) with atomic checkpoints, resume,
 * unmatchedComics reporting, dead-letter retries, and proxy pool support.
 *
 * Exit codes:
 * - 0: Completed, completed_with_warnings, dry_run, or paused_stopped
 * - 1: Validation/runtime failure
 * - 2: Graceful halt due to exhausted/blocked proxy pool (paused_proxy_exhausted)
 */

const path = require('path');
const fs = require('fs');

// Load environment variables from project root
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const config = require('./config/scraper.config');
const defaultLogger = require('./config/logger');
const db = require('./config/db');
const { runWithBranchContext } = require('./utils/branchContext');
const { delayBetweenComics: defaultDelayBetweenComics } = require('./utils/delay');
const { loadProxyManagerFromOptions } = require('./scrap-all');
const { ALLOWED_PROXY_MODES } = require('./utils/proxyManager');
const {
  EXIT_CODE_SUCCESS,
  EXIT_CODE_ERROR,
  EXIT_CODE_PROXY_HALT,
  atomicWriteJson,
  loadProgressFile,
  createCoordinatorControl
} = require('./utils/fullScrapeCoordinator');

const {
  getProvider,
  getSupportedSources,
  getChapterTarget
} = require('./scrapers/providerFactory');

const ComicService = require('./services/comic.service');
const ChapterService = require('./services/chapter.service');
const ImageService = require('./services/image.service');

const {
  ALLOWED_MODES,
  ALL_OVERRIDE_FIELDS,
  ALLOWED_CHAPTER_SCOPES,
  isProxyExhaustedError,
  normalizeOverrideOptions,
  overrideSingleComic,
  emitResultJson
} = require('./services/override.service');

/**
 * Compute checkpoint file path for a bulk provider override pair.
 *
 * @param {string} fromSource
 * @param {string} toSource
 * @returns {string}
 */
function getCheckpointPath(fromSource, toSource) {
  const from = String(fromSource || '').trim().toLowerCase();
  const to = String(toSource || '').trim().toLowerCase();
  return path.join(__dirname, `progress-override-${from}-to-${to}.json`);
}

/**
 * Normalize loaded checkpoint JSON into a consistent structure.
 *
 * @param {Object|null} raw
 * @param {string} fromSource
 * @param {string} toSource
 * @returns {Object}
 */
function normalizeCheckpoint(raw, fromSource, toSource) {
  const base = {
    version: 1,
    from: String(fromSource || '').trim().toLowerCase(),
    to: String(toSource || '').trim().toLowerCase(),
    status: 'idle',
    stopReason: null,
    stoppedAt: null,
    completedComics: [],
    unmatchedComics: [],
    failedComics: [],
    lastUpdated: null
  };

  if (!raw || typeof raw !== 'object') {
    return base;
  }

  return {
    ...base,
    from: raw.from || base.from,
    to: raw.to || base.to,
    status: raw.status || 'in_progress',
    stopReason: raw.stopReason || null,
    stoppedAt: raw.stoppedAt || null,
    completedComics: Array.isArray(raw.completedComics) ? raw.completedComics : [],
    unmatchedComics: Array.isArray(raw.unmatchedComics) ? raw.unmatchedComics : [],
    failedComics: Array.isArray(raw.failedComics) ? raw.failedComics : [],
    lastUpdated: raw.lastUpdated || null
  };
}

/**
 * Parse CLI arguments for override-provider.js.
 *
 * @param {string[]} [argv]
 * @returns {Object}
 */
function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    from: null,
    to: null,
    mode: 'full-replace',
    fields: '',
    chaptersScope: undefined,
    switchPrimary: undefined,
    skipImages: false,
    limit: 0,
    resume: false,
    reset: false,
    retryFailed: false,
    retryUnmatched: false,
    dryRun: false,
    json: false,
    proxyMode: 'off',
    branchesPerProxy: 1,
    proxyFile: null,
    proxies: [],
    defaultProtocol: 'http',
    maxProxyFailures: 3,
    proxyCooldown: 10,
    showHelp: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--from' && argv[i + 1]) {
      options.from = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--from=')) {
      options.from = arg.slice('--from='.length).trim().toLowerCase();
    } else if (arg === '--to' && argv[i + 1]) {
      options.to = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--to=')) {
      options.to = arg.slice('--to='.length).trim().toLowerCase();
    } else if (arg === '--mode' && argv[i + 1]) {
      options.mode = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--mode=')) {
      options.mode = arg.slice('--mode='.length).trim().toLowerCase();
    } else if (arg === '--fields' && argv[i + 1]) {
      options.fields = argv[++i];
    } else if (arg.startsWith('--fields=')) {
      options.fields = arg.slice('--fields='.length);
    } else if (arg === '--chapters' && argv[i + 1]) {
      options.chaptersScope = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--chapters=')) {
      options.chaptersScope = arg.slice('--chapters='.length).trim().toLowerCase();
    } else if (arg === '--switch-primary') {
      options.switchPrimary = true;
    } else if (arg === '--no-switch-primary') {
      options.switchPrimary = false;
    } else if (arg === '--skip-images') {
      options.skipImages = true;
    } else if (arg === '--limit' && argv[i + 1]) {
      options.limit = Math.max(0, parseInt(argv[++i], 10) || 0);
    } else if (arg.startsWith('--limit=')) {
      options.limit = Math.max(0, parseInt(arg.slice('--limit='.length), 10) || 0);
    } else if (arg === '--resume') {
      options.resume = true;
    } else if (arg === '--reset') {
      options.reset = true;
    } else if (arg === '--retry-failed') {
      options.retryFailed = true;
    } else if (arg === '--retry-unmatched') {
      options.retryUnmatched = true;
    } else if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--proxy-mode' && argv[i + 1]) {
      options.proxyMode = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--proxy-mode=')) {
      options.proxyMode = arg.slice('--proxy-mode='.length).trim().toLowerCase();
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
    } else if (arg.startsWith('--max-proxy-failures=')) {
      options.maxProxyFailures = Math.max(1, parseInt(arg.slice('--max-proxy-failures='.length), 10) || 3);
    } else if (arg === '--proxy-cooldown' && argv[i + 1]) {
      options.proxyCooldown = Math.max(1, parseInt(argv[++i], 10) || 10);
    } else if (arg.startsWith('--proxy-cooldown=')) {
      options.proxyCooldown = Math.max(1, parseInt(arg.slice('--proxy-cooldown='.length), 10) || 10);
    } else if (arg === '--help' || arg === '-h') {
      options.showHelp = true;
    }
  }

  return options;
}

function printHelp() {
  console.log(`
AF-Komik Bulk Provider Recovery CLI

Usage:
  node override-provider.js --from <broken> --to <healthy> [options]

Options:
  --from <name>              Problematic source provider: ${getSupportedSources().join(' | ')} (required)
  --to <name>                Healthy target provider: ${getSupportedSources().join(' | ')} (required)
  --mode <mode>              ${ALLOWED_MODES.join(' | ')} (default: full-replace)
  --fields <csv>             Fields for selective mode: ${ALL_OVERRIDE_FIELDS.join(',')},metadata
  --chapters <scope>         ${ALLOWED_CHAPTER_SCOPES.join(' | ')}
  --switch-primary           Switch primary provider (default: true in full-replace)
  --no-switch-primary        Keep original primary provider
  --skip-images              Skip chapter image scraping/replacement
  --limit <n>                Maximum comics to process (default: 0 = all)
  --resume                   Resume from checkpoint (skips completed & unmatched)
  --reset                    Delete previous checkpoint and start fresh
  --retry-failed             Retry only comics recorded in failedComics
  --retry-unmatched          Re-check comics recorded in unmatchedComics
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --dry-run                  Preview planned changes without modifying DB/checkpoint
  --json                     Emit structured JSON result between sentinel markers
  --help                     Show help
  `);
}

/**
 * Execute bulk provider override with atomic checkpointing and graceful halt.
 *
 * @param {Object} params
 * @returns {Promise<{ ok: boolean, status: string, exitCode: number, stats: Object, checkpoint: Object }>}
 */
async function runBulkProviderOverride({
  options,
  comics = [],
  provider,
  getChapterTarget: chapterTargetFn = getChapterTarget,
  services = { ComicService, ChapterService, ImageService },
  proxyManager = null,
  checkpointPath = null,
  delays = {},
  logger = defaultLogger,
  control = null
}) {
  const delayComicsFn = delays.delayBetweenComics || defaultDelayBetweenComics;
  const fromSource = String(options.from || '').trim().toLowerCase();
  const toSource = String(options.to || '').trim().toLowerCase();
  const dryRun = Boolean(options.dryRun);

  if (options.reset && !dryRun && checkpointPath && fs.existsSync(checkpointPath)) {
    try {
      fs.unlinkSync(checkpointPath);
      logger.info('Previous override checkpoint reset');
    } catch (err) {
      logger.warn(`Failed to reset override checkpoint: ${err.message}`);
    }
  }

  let loadedRaw = null;
  if ((options.resume || options.retryFailed || options.retryUnmatched) && !options.reset && checkpointPath) {
    loadedRaw = loadProgressFile(checkpointPath, logger);
    if (loadedRaw) {
      logger.info(
        `Loaded override checkpoint: ${loadedRaw.completedComics?.length || 0} completed, ` +
        `${loadedRaw.unmatchedComics?.length || 0} unmatched, ` +
        `${loadedRaw.failedComics?.length || 0} failed`
      );
    }
  }

  const baseCheckpoint = normalizeCheckpoint(loadedRaw, fromSource, toSource);
  const completedMap = new Map();
  for (const item of baseCheckpoint.completedComics) {
    if (item && item.param) completedMap.set(item.param, item);
  }
  const unmatchedMap = new Map();
  for (const item of baseCheckpoint.unmatchedComics) {
    if (item && item.param) unmatchedMap.set(item.param, item);
  }
  const failedMap = new Map();
  for (const item of baseCheckpoint.failedComics) {
    if (item && item.param) failedMap.set(item.param, item);
  }

  // Build work queue according to flags
  const retryOnlyMode = (options.retryFailed || options.retryUnmatched) && !options.resume;
  const workQueue = comics.filter((comic) => {
    if (!comic || !comic.param) return false;
    if (retryOnlyMode) {
      if (options.retryFailed && failedMap.has(comic.param)) return true;
      if (options.retryUnmatched && unmatchedMap.has(comic.param)) return true;
      return false;
    }
    if (completedMap.has(comic.param)) return false;
    if (unmatchedMap.has(comic.param) && !options.retryUnmatched) return false;
    return true;
  });

  const stats = {
    startTime: new Date().toISOString(),
    endTime: null,
    totalInQueue: workQueue.length,
    processed: 0,
    succeeded: 0,
    unmatched: 0,
    failed: 0,
    chaptersReplaced: 0,
    chaptersInserted: 0,
    imagesReplaced: 0,
    imagesInserted: 0,
    primarySwitched: 0,
    plannedChaptersReplace: 0,
    plannedChaptersInsert: 0
  };

  let halted = false;
  let haltStatus = null;
  let stopReason = null;
  let stoppedAt = null;

  const buildCheckpoint = (statusOverride = 'in_progress') => ({
    version: 1,
    from: fromSource,
    to: toSource,
    mode: options.mode,
    status: statusOverride,
    stopReason,
    stoppedAt,
    completedComics: [...completedMap.values()],
    unmatchedComics: [...unmatchedMap.values()],
    failedComics: [...failedMap.values()],
    stats: { ...stats },
    lastUpdated: new Date().toISOString()
  });

  const persistCheckpoint = (statusOverride = 'in_progress') => {
    if (dryRun || !checkpointPath) return;
    try {
      atomicWriteJson(checkpointPath, buildCheckpoint(statusOverride));
    } catch (err) {
      logger.warn(`Failed to save override checkpoint atomically: ${err.message}`);
    }
  };

  const triggerHalt = (status, reason) => {
    if (halted) return;
    halted = true;
    haltStatus = status;
    stopReason = reason;
    stoppedAt = new Date().toISOString();
    logger.warn(`Bulk override halted (${status}): ${reason}`);
    persistCheckpoint(status);
  };

  if (control && typeof control._bind === 'function') {
    control._bind((reason) => {
      triggerHalt('paused_stopped', `Stopped by signal: ${reason}`);
    });
  }

  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const userAgent = envUa || config.http.userAgent;

  await runWithBranchContext(
    { branchId: 1, proxyManager, userAgent },
    async () => {
      for (let i = 0; i < workQueue.length; i++) {
        if (halted) break;

        const comic = workQueue[i];
        logger.progress('Override', i + 1, workQueue.length, comic.param);

        try {
          const res = await overrideSingleComic({
            comic,
            targetSource: toSource,
            options,
            provider,
            getChapterTarget: chapterTargetFn,
            services,
            delays,
            logger,
            shouldStop: () => halted
          });

          if (res.status === 'dry_run') {
            stats.processed += 1;
            stats.succeeded += 1;
            stats.plannedChaptersReplace += res.chapters?.toReplaceCount || 0;
            stats.plannedChaptersInsert += res.chapters?.toInsertCount || 0;
            logger.info(
              `[DRY RUN] ${comic.param}: fields=${(res.fields?.changed || []).length}, ` +
              `replace=${res.chapters?.toReplaceCount || 0}, insert=${res.chapters?.toInsertCount || 0}`
            );
          } else if (res.status === 'completed' || res.status === 'completed_with_warnings') {
            failedMap.delete(comic.param);
            unmatchedMap.delete(comic.param);
            completedMap.set(comic.param, {
              id: comic.id,
              param: comic.param,
              title: comic.title,
              replaced: res.chapters?.replaced || 0,
              inserted: res.chapters?.inserted || 0,
              switchedPrimary: Boolean(res.switchPrimary?.applied),
              warnings: res.chapters?.failed?.length || 0,
              completedAt: new Date().toISOString()
            });

            stats.processed += 1;
            stats.succeeded += 1;
            stats.chaptersReplaced += res.chapters?.replaced || 0;
            stats.chaptersInserted += res.chapters?.inserted || 0;
            stats.imagesReplaced += res.chapters?.imagesReplaced || 0;
            stats.imagesInserted += res.chapters?.imagesInserted || 0;
            if (res.switchPrimary?.applied) {
              stats.primarySwitched += 1;
            }
          } else if (res.status === 'unmatched') {
            failedMap.delete(comic.param);
            unmatchedMap.set(comic.param, {
              id: comic.id,
              param: comic.param,
              title: comic.title,
              reason: res.reason || 'No exact slug match on target provider',
              checkedAt: new Date().toISOString()
            });
            stats.processed += 1;
            stats.unmatched += 1;
            logger.warn(`[UNMATCHED] ${comic.param}: ${res.reason}`);
          } else if (res.status === 'paused_stopped') {
            // Do NOT mark comic completed so resume picks it up
            triggerHalt('paused_stopped', res.reason || 'Stopped gracefully');
            break;
          } else {
            const prev = failedMap.get(comic.param);
            failedMap.set(comic.param, {
              id: comic.id,
              param: comic.param,
              title: comic.title,
              reason: res.reason || 'Unknown override error',
              attempts: (prev?.attempts || 0) + 1,
              lastTriedAt: new Date().toISOString()
            });
            stats.processed += 1;
            stats.failed += 1;
            logger.error(`[FAILED] ${comic.param}: ${res.reason}`);
          }

          persistCheckpoint('in_progress');
        } catch (err) {
          if (isProxyExhaustedError(err)) {
            // Do NOT mark current comic completed or failed (leave pending for --resume)
            triggerHalt('paused_proxy_exhausted', err.message);
            break;
          }

          const prev = failedMap.get(comic.param);
          failedMap.set(comic.param, {
            id: comic.id,
            param: comic.param,
            title: comic.title,
            reason: err.message,
            attempts: (prev?.attempts || 0) + 1,
            lastTriedAt: new Date().toISOString()
          });
          stats.processed += 1;
          stats.failed += 1;
          logger.error(`[FAILED] ${comic.param}: ${err.message}`);
          persistCheckpoint('in_progress');
        }

        if (!halted && i < workQueue.length - 1) {
          await delayComicsFn();
        }
      }
    }
  );

  stats.endTime = new Date().toISOString();

  let finalStatus = 'completed';
  let exitCode = EXIT_CODE_SUCCESS;

  if (haltStatus === 'paused_proxy_exhausted') {
    finalStatus = 'paused_proxy_exhausted';
    exitCode = EXIT_CODE_PROXY_HALT;
  } else if (haltStatus === 'paused_stopped') {
    finalStatus = 'paused_stopped';
    exitCode = EXIT_CODE_SUCCESS;
  } else if (dryRun) {
    finalStatus = 'dry_run';
    exitCode = EXIT_CODE_SUCCESS;
  } else if (failedMap.size > 0 || unmatchedMap.size > 0) {
    finalStatus = 'completed_with_warnings';
    exitCode = EXIT_CODE_SUCCESS;
  }

  const finalCheckpoint = buildCheckpoint(finalStatus);
  persistCheckpoint(finalStatus);

  return {
    ok: exitCode === EXIT_CODE_SUCCESS,
    status: finalStatus,
    exitCode,
    stats,
    checkpoint: finalCheckpoint
  };
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));

  if (options.showHelp) {
    printHelp();
    process.exit(EXIT_CODE_SUCCESS);
  }

  // Validate CLI arguments BEFORE initializing DB
  let proxyManager;
  try {
    if (!options.from || !options.to) {
      throw new Error('Both --from <provider> and --to <provider> are required');
    }
    if (options.from === options.to) {
      throw new Error(`--from and --to must be different providers (both are "${options.from}")`);
    }
    getProvider(options.from);
    getProvider(options.to);
    normalizeOverrideOptions(options);
    proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(1);
  } catch (err) {
    defaultLogger.error(`Validation error: ${err.message}`);
    if (options.json) {
      emitResultJson({ ok: false, status: 'failed', reason: err.message });
    }
    process.exit(EXIT_CODE_ERROR);
  }

  const provider = getProvider(options.to);
  const checkpointPath = getCheckpointPath(options.from, options.to);

  defaultLogger.separator(`AF-KOMIK BULK PROVIDER RECOVERY (${options.from.toUpperCase()} -> ${options.to.toUpperCase()})`);
  defaultLogger.info(`Mode: ${options.mode} | Limit: ${options.limit || 'all'} | Resume: ${options.resume} | Reset: ${options.reset}`);
  defaultLogger.info(`Retry failed: ${options.retryFailed} | Retry unmatched: ${options.retryUnmatched} | Dry run: ${options.dryRun}`);
  defaultLogger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  defaultLogger.info(`Checkpoint: ${checkpointPath}`);

  const control = createCoordinatorControl();
  const handleSignal = (signal) => {
    defaultLogger.warn(`Received ${signal}, initiating graceful halt...`);
    control.requestStop(signal);
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  let exitCode = EXIT_CODE_ERROR;
  let result = null;

  try {
    await db.initializePool({ connectionLimit: Math.min(db.resolvePoolLimit(), 3) });
    await db.runMigrations();

    let comics = [];
    const retryOnlyMode = (options.retryFailed || options.retryUnmatched) && !options.resume && !options.reset;

    if (retryOnlyMode) {
      const raw = loadProgressFile(checkpointPath, defaultLogger);
      const cp = normalizeCheckpoint(raw, options.from, options.to);
      const targetIds = new Set();
      if (options.retryFailed) {
        for (const item of cp.failedComics) {
          if (item && item.id) targetIds.add(Number(item.id));
        }
      }
      if (options.retryUnmatched) {
        for (const item of cp.unmatchedComics) {
          if (item && item.id) targetIds.add(Number(item.id));
        }
      }
      const ids = [...targetIds].filter(id => Number.isInteger(id) && id > 0);
      if (ids.length > 0) {
        const placeholders = ids.map(() => '?').join(', ');
        let sql = `
          SELECT id, param, title, thumbnail, description, synopsis, genres,
                 latest_chapter, status, author, comic_type, source, source_id, last_scraped
          FROM komik
          WHERE id IN (${placeholders})
          ORDER BY id ASC
        `;
        const params = [...ids];
        if (options.limit > 0) {
          sql += ' LIMIT ?';
          params.push(options.limit);
        }
        comics = await db.query(sql, params);
      }
    } else {
      let sql = `
        SELECT id, param, title, thumbnail, description, synopsis, genres,
               latest_chapter, status, author, comic_type, source, source_id, last_scraped
        FROM komik
        WHERE source = ?
        ORDER BY id ASC
      `;
      const params = [options.from];
      if (options.limit > 0) {
        sql += ' LIMIT ?';
        params.push(options.limit);
      }
      comics = await db.query(sql, params);
    }

    defaultLogger.info(`Loaded ${comics.length} comics for bulk override queue`);

    result = await runBulkProviderOverride({
      options,
      comics,
      provider,
      getChapterTarget,
      services: { ComicService, ChapterService, ImageService },
      proxyManager,
      checkpointPath,
      logger: defaultLogger,
      control
    });

    exitCode = result.exitCode;
    const { stats, checkpoint, status } = result;

    defaultLogger.separator(`BULK OVERRIDE ${status.toUpperCase()}`);
    defaultLogger.info(`Status: ${status} (exitCode=${exitCode})`);
    if (checkpoint.stopReason) {
      defaultLogger.warn(`Stop reason: ${checkpoint.stopReason}`);
    }
    defaultLogger.info(`Queue: ${stats.totalInQueue} | Processed: ${stats.processed} | Succeeded: ${stats.succeeded} | Unmatched: ${stats.unmatched} | Failed: ${stats.failed}`);
    defaultLogger.info(`Chapters: replaced=${stats.chaptersReplaced} (images=${stats.imagesReplaced}), inserted=${stats.chaptersInserted} (images=${stats.imagesInserted}), primarySwitched=${stats.primarySwitched}`);
    defaultLogger.info(`Checkpoint totals: completed=${checkpoint.completedComics.length}, unmatched=${checkpoint.unmatchedComics.length}, failed=${checkpoint.failedComics.length}`);
  } catch (err) {
    result = {
      ok: false,
      status: 'failed',
      exitCode: EXIT_CODE_ERROR,
      reason: err.message
    };
    defaultLogger.error(`Bulk override failed: ${err.message}`);
    defaultLogger.error(err.stack);
    exitCode = EXIT_CODE_ERROR;
  } finally {
    if (options.json && result) {
      emitResultJson(result);
    }
    await db.closePool();
    defaultLogger.close();
  }

  process.exit(exitCode);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal error:', err);
    process.exit(EXIT_CODE_ERROR);
  });
}

module.exports = {
  parseCliArgs,
  getCheckpointPath,
  normalizeCheckpoint,
  runBulkProviderOverride
};
