#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Single Comic Override CLI
 * ===========================================
 *
 * Overrides selected fields/chapters (selective) or performs a full in-place
 * replacement (full-replace) of a single existing comic from a target provider
 * without altering komik.id, komik.param, chapter.id, or chapter.param.
 *
 * Exit codes:
 * - 0: Completed, completed_with_warnings, paused_stopped, dry_run (incl. unmatched preview)
 * - 1: Validation/runtime failure or non-dry-run unmatched
 * - 2: Graceful halt due to exhausted/blocked proxy pool (paused_proxy_exhausted)
 */

const path = require('path');

// Load environment variables from project root
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const config = require('./config/scraper.config');
const logger = require('./config/logger');
const db = require('./config/db');
const { runWithBranchContext } = require('./utils/branchContext');
const { loadProxyManagerFromOptions } = require('./scrap-all');
const { ALLOWED_PROXY_MODES } = require('./utils/proxyManager');
const {
  EXIT_CODE_SUCCESS,
  EXIT_CODE_ERROR,
  EXIT_CODE_PROXY_HALT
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
 * Parse CLI arguments for override-comic.js.
 *
 * @param {string[]} [argv]
 * @returns {Object}
 */
function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    comicParam: null,
    source: null,
    sourceId: null,
    mode: 'selective',
    fields: '',
    chaptersScope: undefined,
    chapterList: '',
    switchPrimary: undefined,
    skipImages: false,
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

    if ((arg === '--comic') && argv[i + 1]) {
      options.comicParam = argv[++i].trim();
    } else if (arg.startsWith('--comic=')) {
      options.comicParam = arg.slice('--comic='.length).trim();
    } else if (arg === '--source' && argv[i + 1]) {
      options.source = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--source=')) {
      options.source = arg.slice('--source='.length).trim().toLowerCase();
    } else if (arg === '--source-id' && argv[i + 1]) {
      options.sourceId = argv[++i].trim();
    } else if (arg.startsWith('--source-id=')) {
      options.sourceId = arg.slice('--source-id='.length).trim();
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
    } else if (arg === '--chapter-list' && argv[i + 1]) {
      options.chapterList = argv[++i];
    } else if (arg.startsWith('--chapter-list=')) {
      options.chapterList = arg.slice('--chapter-list='.length);
    } else if (arg === '--switch-primary') {
      options.switchPrimary = true;
    } else if (arg === '--no-switch-primary') {
      options.switchPrimary = false;
    } else if (arg === '--skip-images') {
      options.skipImages = true;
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
    } else if (!arg.startsWith('--') && !options.comicParam) {
      options.comicParam = arg.trim();
    }
  }

  return options;
}

function printHelp() {
  console.log(`
AF-Komik Single Comic Override / Recovery CLI

Usage:
  node override-comic.js <comic-param> --source <provider> [options]

Options:
  --comic <param>            Target comic slug in DB (or positional arg)
  --source <name>            Provider source: ${getSupportedSources().join(' | ')} (required)
  --source-id <id>           Explicit provider ID/slug (overrides exact slug lookup)
  --mode <mode>              ${ALLOWED_MODES.join(' | ')} (default: selective)
  --fields <csv>             Fields to override: ${ALL_OVERRIDE_FIELDS.join(',')},metadata
  --chapters <scope>         ${ALLOWED_CHAPTER_SCOPES.join(' | ')} (default: none, or selected if --chapter-list given)
  --chapter-list <spec>      e.g. "1, 5, 10-15, 18.5, prologue"
  --switch-primary           Switch komik.source / komik_source primary to target provider
  --no-switch-primary        Keep current primary provider (useful in full-replace)
  --skip-images              Skip chapter image scraping/replacement
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --dry-run                  Preview diffs & chapter plan without modifying DB
  --json                     Emit structured JSON result between sentinel markers
  --help                     Show help
  `);
}

async function runOverrideComic({ options, proxyManager, shouldStop = () => false, services = { ComicService, ChapterService, ImageService } }) {
  const provider = getProvider(options.source);
  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const userAgent = envUa || config.http.userAgent;

  const comic = await services.ComicService.getByParam(options.comicParam);
  if (!comic) {
    return {
      ok: false,
      status: 'failed',
      dryRun: Boolean(options.dryRun),
      mode: options.mode,
      comic: { id: null, param: options.comicParam, title: null },
      reason: `Comic not found in database: "${options.comicParam}"`
    };
  }

  return runWithBranchContext(
    { branchId: 1, proxyManager, userAgent },
    () => overrideSingleComic({
      comic,
      targetSource: options.source,
      explicitSourceId: options.sourceId,
      options,
      provider,
      getChapterTarget,
      services,
      logger,
      shouldStop
    })
  );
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
    if (!options.comicParam) {
      throw new Error('Comic parameter is required (positional <comic-param> or --comic <param>)');
    }
    if (!options.source) {
      throw new Error(`--source is required (${getSupportedSources().join(' | ')})`);
    }
    getProvider(options.source);
    normalizeOverrideOptions(options);
    proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(1);
  } catch (err) {
    logger.error(`Validation error: ${err.message}`);
    if (options.json) {
      emitResultJson({ ok: false, status: 'failed', reason: err.message });
    }
    process.exit(EXIT_CODE_ERROR);
  }

  let stopRequested = false;
  const handleSignal = (signal) => {
    logger.warn(`Received ${signal}, stopping gracefully after current chapter...`);
    stopRequested = true;
  };
  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  logger.separator(`AF-KOMIK COMIC OVERRIDE (${options.mode.toUpperCase()})`);
  logger.info(`Comic: ${options.comicParam} | Target: ${options.source}${options.sourceId ? ` (${options.sourceId})` : ''}`);
  logger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  logger.info(`Options: dryRun=${options.dryRun}, skipImages=${options.skipImages}, chapters=${options.chaptersScope || 'auto'}, switchPrimary=${options.switchPrimary}`);

  let exitCode = EXIT_CODE_ERROR;
  let result = null;

  try {
    await db.initializePool({ connectionLimit: Math.min(db.resolvePoolLimit(), 3) });
    await db.runMigrations();

    result = await runOverrideComic({
      options,
      proxyManager,
      shouldStop: () => stopRequested
    });

    if (result.status === 'dry_run') {
      logger.info(`[DRY RUN] Matched via ${result.target?.resolvedBy} (${result.target?.sourceId})`);
      logger.info(`[DRY RUN] Fields to change (${result.fields?.changed?.length || 0}): ${(result.fields?.changed || []).join(', ') || 'none'}`);
      logger.info(`[DRY RUN] Chapters: replace=${result.chapters?.toReplaceCount || 0}, insert=${result.chapters?.toInsertCount || 0}, preservedOldOnly=${result.chapters?.preservedOldOnlyCount || 0}`);
      exitCode = EXIT_CODE_SUCCESS;
    } else if (result.status === 'unmatched') {
      logger.warn(`[UNMATCHED] ${result.reason}`);
      exitCode = options.dryRun ? EXIT_CODE_SUCCESS : EXIT_CODE_ERROR;
    } else if (result.status === 'failed') {
      logger.error(`[FAILED] ${result.reason}`);
      exitCode = EXIT_CODE_ERROR;
    } else {
      logger.separator(`OVERRIDE ${result.status.toUpperCase()}`);
      logger.info(`Fields updated: ${(result.fields?.changed || []).join(', ') || 'none'}`);
      logger.info(`Chapters: replaced=${result.chapters?.replaced || 0} (images=${result.chapters?.imagesReplaced || 0}), inserted=${result.chapters?.inserted || 0} (images=${result.chapters?.imagesInserted || 0}), failed=${result.chapters?.failed?.length || 0}`);
      logger.info(`Primary switch: requested=${result.switchPrimary?.requested}, applied=${result.switchPrimary?.applied}${result.switchPrimary?.reason ? ` (${result.switchPrimary.reason})` : ''}`);
      exitCode = EXIT_CODE_SUCCESS;
    }
  } catch (err) {
    if (isProxyExhaustedError(err)) {
      result = {
        ok: false,
        status: 'paused_proxy_exhausted',
        dryRun: Boolean(options.dryRun),
        mode: options.mode,
        comic: { param: options.comicParam },
        target: { source: options.source },
        reason: err.message
      };
      logger.error(`Proxy pool exhausted: ${err.message}`);
      exitCode = EXIT_CODE_PROXY_HALT;
    } else {
      result = {
        ok: false,
        status: 'failed',
        dryRun: Boolean(options.dryRun),
        mode: options.mode,
        comic: { param: options.comicParam },
        target: { source: options.source },
        reason: err.message
      };
      logger.error(`Override failed: ${err.message}`);
      exitCode = EXIT_CODE_ERROR;
    }
  } finally {
    if (options.json && result) {
      emitResultJson(result);
    }
    await db.closePool();
    logger.close();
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
  runOverrideComic
};
