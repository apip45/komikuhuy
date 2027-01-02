#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Fix Missing Chapters
 * ===========================================
 * 
 * Scans all comics in database and fixes missing chapters.
 * Compares website chapter list with database and syncs differences.
 * 
 * Usage:
 *   node fix-chapters.js [options]
 * 
 * Options:
 *   --limit <n>         Maximum comics to check (default: all)
 *   --comic <param>     Fix specific comic by param
 *   --skip-images       Don't scrape images for new chapters
 *   --dry-run           Show what would be fixed without making changes
 *   --help              Show help
 * 
 * This script is designed to fix incomplete chapter data
 * caused by previous scraping issues.
 */

const path = require('path');

// Load environment variables
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const config = require('./config/scraper.config');
const logger = require('./config/logger');
const db = require('./config/db');
const { delayBetweenComics, delayBetweenChapters } = require('./utils/delay');
const { runWithBranchContext } = require('./utils/branchContext');
const { loadProxyManagerFromOptions } = require('./scrap-all');
const { ALLOWED_PROXY_MODES } = require('./utils/proxyManager');
const {
  EXIT_CODE_ERROR,
  EXIT_CODE_PROXY_HALT
} = require('./utils/fullScrapeCoordinator');

const isProxyExhaustedError = (err) => Boolean(err && (err.isProxyExhausted || err.code === 'PROXY_EXHAUSTED'));

// Provider factory
const {
  getProvider,
  getSupportedSources,
  getDetailTarget,
  getChapterTarget
} = require('./scrapers/providerFactory');

// Services
const ComicService = require('./services/comic.service');
const ChapterService = require('./services/chapter.service');
const ImageService = require('./services/image.service');

// =============================================
// Command Line Arguments
// =============================================

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    source: 'all', // all | komiku | shinigami
    limit: 0, // 0 = all
    comicParam: null,
    skipImages: false,
    dryRun: false,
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

    if (arg === '--source' && argv[i + 1]) {
      opts.source = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice('--source='.length).trim().toLowerCase();
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = parseInt(argv[++i], 10) || 0;
    } else if (arg.startsWith('--limit=')) {
      opts.limit = parseInt(arg.slice('--limit='.length), 10) || 0;
    } else if (arg === '--comic' && argv[i + 1]) {
      opts.comicParam = argv[++i];
    } else if (arg.startsWith('--comic=')) {
      opts.comicParam = arg.slice('--comic='.length);
    } else if (arg === '--skip-images') {
      opts.skipImages = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--proxy-mode' && argv[i + 1]) {
      opts.proxyMode = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--proxy-mode=')) {
      opts.proxyMode = arg.slice('--proxy-mode='.length).trim().toLowerCase();
    } else if (arg === '--proxy-file' && argv[i + 1]) {
      opts.proxyFile = argv[++i];
    } else if (arg.startsWith('--proxy-file=')) {
      opts.proxyFile = arg.slice('--proxy-file='.length);
    } else if (arg === '--proxy' && argv[i + 1]) {
      opts.proxies.push(argv[++i]);
    } else if (arg.startsWith('--proxy=')) {
      opts.proxies.push(arg.slice('--proxy='.length));
    } else if (arg === '--default-protocol' && argv[i + 1]) {
      opts.defaultProtocol = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--default-protocol=')) {
      opts.defaultProtocol = arg.slice('--default-protocol='.length).trim().toLowerCase();
    } else if (arg === '--max-proxy-failures' && argv[i + 1]) {
      opts.maxProxyFailures = Math.max(1, parseInt(argv[++i], 10) || 3);
    } else if (arg.startsWith('--max-proxy-failures=')) {
      opts.maxProxyFailures = Math.max(1, parseInt(arg.slice('--max-proxy-failures='.length), 10) || 3);
    } else if (arg === '--proxy-cooldown' && argv[i + 1]) {
      opts.proxyCooldown = Math.max(1, parseInt(argv[++i], 10) || 10);
    } else if (arg.startsWith('--proxy-cooldown=')) {
      opts.proxyCooldown = Math.max(1, parseInt(arg.slice('--proxy-cooldown='.length), 10) || 10);
    } else if (arg === '--help' || arg === '-h') {
      opts.showHelp = true;
    }
  }

  return opts;
}

let options = parseCliArgs([]);

// =============================================
// Statistics Tracking
// =============================================

const stats = {
  startTime: null,
  endTime: null,
  comicsChecked: 0,
  comicsWithMissing: 0,
  chaptersFound: 0,
  chaptersInserted: 0,
  chaptersFailed: 0,
  imagesInserted: 0
};

// =============================================
// Processing Functions
// =============================================

/**
 * Fix chapters for a single comic
 */
async function fixComicChapters(comic) {
  const { id, param } = comic;
  const source = comic.source || 'komiku';
  
  try {
    const provider = getProvider(source);
    const detailTarget = getDetailTarget(comic);

    // Scrape comic detail to get full chapter list
    const detail = await provider.ComicDetailScraper.scrape(detailTarget);
    
    if (!detail || !detail.chapters || detail.chapters.length === 0) {
      logger.warn(`No chapters found on ${source} for ${param}`);
      return { missing: 0, inserted: 0 };
    }
    
    // Get existing chapters from database across providers
    const existingKeys = await ChapterService.getExistingChapterKeys(id);
    const existingCount = existingKeys.count;
    const scrapedCount = detail.chapters.length;

    const seenParams = new Set();
    const seenSourceIds = new Set();
    const seenNumbers = new Set();
    
    // Find missing chapters (matching by param, external source_id, or canonical chapter_number)
    const missingChapters = detail.chapters.filter(ch => {
      if (!ch || !ch.param) return false;
      const chSourceId = ch.sourceId || ch.source_id || null;
      const chNum = ChapterService.extractChapterNumber(
        ch.label,
        ch.param,
        ch.number ?? ch.chapterNumber ?? ch.chapter_number ?? null
      );
      const chNumKey = ChapterService.toChapterNumberKey(chNum);

      if (existingKeys.params.has(ch.param) || seenParams.has(ch.param)) return false;
      if (chSourceId && (existingKeys.sourceIds.has(chSourceId) || seenSourceIds.has(chSourceId))) return false;
      if (chNumKey !== null && (existingKeys.numbers.has(chNumKey) || seenNumbers.has(chNumKey))) return false;

      seenParams.add(ch.param);
      if (chSourceId) seenSourceIds.add(chSourceId);
      if (chNumKey !== null) seenNumbers.add(chNumKey);
      return true;
    });
    
    if (missingChapters.length === 0) {
      logger.debug(`[${param}] [${source}] Complete: ${existingCount}/${scrapedCount} chapters`);
      return { missing: 0, inserted: 0 };
    }
    
    stats.comicsWithMissing++;
    stats.chaptersFound += missingChapters.length;
    
    logger.info(`[${param}] [${source}] Found ${missingChapters.length} missing chapters (DB: ${existingCount}, Web: ${scrapedCount})`);
    
    // Log which chapters are missing
    const missingLabels = missingChapters.map(ch => ch.label).slice(0, 10);
    logger.info(`  Missing: ${missingLabels.join(', ')}${missingChapters.length > 10 ? '...' : ''}`);
    
    if (options.dryRun) {
      return { missing: missingChapters.length, inserted: 0 };
    }
    
    // Insert missing chapters
    let insertedCount = 0;
    
    for (const chapter of missingChapters) {
      try {
        const result = await ChapterService.insert({
          comicId: id,
          param: chapter.param,
          sourceId: chapter.sourceId || null,
          source: chapter.source || source,
          number: chapter.number ?? chapter.chapterNumber ?? chapter.chapter_number ?? null,
          label: chapter.label,
          releaseDate: chapter.releaseDate
        });
        
        if (result.insertId) {
          insertedCount++;
          stats.chaptersInserted++;
          
          // Scrape images for new chapter
          if (!options.skipImages) {
            try {
              const chapterTarget = getChapterTarget(chapter);
              const chapterData = await provider.ChapterScraper.scrape(chapterTarget, {
                comicParam: param,
                chapterParam: chapter.param
              });
              if (chapterData.images && chapterData.images.length > 0) {
                const imgResult = await ImageService.bulkInsert(result.insertId, chapterData.images);
                stats.imagesInserted += imgResult.inserted;
              }
              await delayBetweenChapters();
            } catch (imgErr) {
              if (isProxyExhaustedError(imgErr)) {
                throw imgErr;
              }
              logger.warn(`Failed to scrape images for ${chapter.param}: ${imgErr.message}`);
            }
          }
        }
      } catch (err) {
        logger.warn(`Failed to insert chapter ${chapter.param}: ${err.message}`);
        stats.chaptersFailed++;
      }
    }
    
    logger.info(`  Inserted: ${insertedCount}/${missingChapters.length} chapters`);
    
    return { missing: missingChapters.length, inserted: insertedCount };
    
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      throw error;
    }
    logger.error(`Failed to fix chapters for ${param}: ${error.message}`);
    return { missing: 0, inserted: 0, error };
  }
}

// =============================================
// Main Execution
// =============================================

function printHelp() {
  console.log(`
AF-Komik Fix Missing Chapters

Usage:
  node fix-chapters.js [options]

Options:
  --source <name>            Scraper source: all | ${getSupportedSources().join(' | ')} (default: all)
  --limit <n>                Maximum comics to check (default: all)
  --comic <param>            Fix specific comic by param
  --skip-images              Don't scrape images for new chapters
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable; prefer --proxy-file for passwords)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --dry-run                  Show what would be fixed without making changes
  --help                     Show help
  `);
}

async function main() {
  options = parseCliArgs(process.argv.slice(2));
  if (options.showHelp) {
    printHelp();
    process.exit(0);
  }

  let proxyManager;
  try {
    if (options.source !== 'all') {
      getProvider(options.source);
    }
    proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(1);
  } catch (err) {
    logger.error(`Configuration/proxy error: ${err.message}`);
    logger.close();
    process.exit(EXIT_CODE_ERROR);
  }

  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const userAgent = envUa || config.http.userAgent;

  logger.separator('AF-KOMIK FIX MISSING CHAPTERS');
  logger.info('Scanning for missing chapters...');
  logger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  logger.info(`Options: source=${options.source}, limit=${options.limit}, comic=${options.comicParam || 'all'}, skipImages=${options.skipImages}, dryRun=${options.dryRun}`);
  
  stats.startTime = new Date();
  let exitCode = 0;
  
  try {
    // Initialize database connection and ensure multi-source columns exist
    await db.initializePool();
    await db.runMigrations();
    logger.info('Database connection established');
    
    let comics = [];
    
    if (options.comicParam) {
      // Fix specific comic
      const comic = await ComicService.getByParam(options.comicParam);
      if (!comic) {
        logger.error(`Comic not found: ${options.comicParam}`);
        exitCode = EXIT_CODE_ERROR;
        return;
      }
      comics = [comic];
    } else {
      // Get all comics (optionally filtered by source and/or limit)
      const params = [];
      let whereClause = '';
      if (options.source !== 'all') {
        whereClause = 'WHERE source = ?';
        params.push(options.source);
      }

      let sql = `SELECT id, param, title, status, source, source_id FROM komik ${whereClause} ORDER BY id ASC`;
      if (options.limit > 0) {
        sql += ' LIMIT ?';
        params.push(options.limit);
      }
      
      comics = await db.query(sql, params);
    }
    
    logger.info(`Checking ${comics.length} comics for missing chapters...`);
    logger.separator('Processing');
    
    await runWithBranchContext(
      { branchId: 1, proxyManager, userAgent },
      async () => {
        for (let i = 0; i < comics.length; i++) {
          const comic = comics[i];
          logger.progress('Comics', i + 1, comics.length, comic.param);
          stats.comicsChecked++;
          await fixComicChapters(comic);
          await delayBetweenComics();
        }
      }
    );
    
    // ========================================
    // Summary
    // ========================================
    
    stats.endTime = new Date();
    const duration = (stats.endTime - stats.startTime) / 1000;
    
    logger.separator('FIX COMPLETE');
    logger.info(`Duration: ${Math.round(duration / 60)} minutes`);
    logger.info('');
    logger.info('Summary:');
    logger.info(`  Comics Checked:      ${stats.comicsChecked}`);
    logger.info(`  Comics with Missing: ${stats.comicsWithMissing}`);
    logger.info(`  Chapters Found:      ${stats.chaptersFound}`);
    logger.info(`  Chapters Inserted:   ${stats.chaptersInserted}`);
    logger.info(`  Chapters Failed:     ${stats.chaptersFailed}`);
    logger.info(`  Images Inserted:     ${stats.imagesInserted}`);
    
    if (options.dryRun) {
      logger.info('');
      logger.info('[DRY RUN] No changes were made to the database');
    }
    
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      logger.error(`Proxy pool exhausted — halting safely without falling back to direct IP: ${error.message}`);
      exitCode = EXIT_CODE_PROXY_HALT;
    } else {
      logger.error(`Fix failed: ${error.message}`);
      logger.error(error.stack);
      exitCode = EXIT_CODE_ERROR;
    }
  } finally {
    await db.closePool();
    logger.close();
  }

  process.exit(exitCode);
}

// Run the fixer when invoked directly
if (require.main === module) {
  main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(EXIT_CODE_ERROR);
  });
}

module.exports = { parseCliArgs };
