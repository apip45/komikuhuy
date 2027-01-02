#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Latest/Periodic Scrape
 * ===========================================
 * 
 * Periodic scraper for updating the database.
 * Only scrapes latest updates and new chapters.
 * 
 * Usage:
 *   node scrap-latest.js [options]
 * 
 * Options:
 *   --pages <n>         Number of pages to scan (default: 10)
 *   --limit <n>         Maximum comics to process (default: 100)
 *   --skip-images       Only update chapters, skip image scraping
 *   --dry-run           Parse but don't save to database
 *   --help              Show help
 * 
 * Recommended: Run this script every 1-6 hours via cron
 * Example cron: 0 0,6,12,18 * * * cd /path/to/scraper && node scrap-latest.js
 */

const path = require('path');

// Load environment variables
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const logger = require('./config/logger');
const db = require('./config/db');
const config = require('./config/scraper.config');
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

// =============================================
// Command Line Arguments
// =============================================

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    source: DEFAULT_SOURCE,
    pages: config.limits.latestPageLimit,
    limit: config.limits.latestComicLimit,
    skipImages: false,
    dryRun: false,
    updateOngoing: false,  // Also update ongoing comics that haven't been scraped recently
    ongoingLimit: 50,      // How many ongoing comics to update
    ongoingHours: 24,      // Update comics not scraped in this many hours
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
      opts.source = argsValue(argv[++i]).toLowerCase();
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice('--source='.length).trim().toLowerCase();
    } else if (arg === '--pages' && argv[i + 1]) {
      opts.pages = parseInt(argv[++i], 10) || 10;
    } else if (arg.startsWith('--pages=')) {
      opts.pages = parseInt(arg.slice('--pages='.length), 10) || 10;
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = parseInt(argv[++i], 10) || 100;
    } else if (arg.startsWith('--limit=')) {
      opts.limit = parseInt(arg.slice('--limit='.length), 10) || 100;
    } else if (arg === '--skip-images') {
      opts.skipImages = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--update-ongoing') {
      opts.updateOngoing = true;
    } else if (arg === '--ongoing-limit' && argv[i + 1]) {
      opts.ongoingLimit = parseInt(argv[++i], 10) || 50;
    } else if (arg === '--ongoing-hours' && argv[i + 1]) {
      opts.ongoingHours = parseInt(argv[++i], 10) || 24;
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

function argsValue(v) {
  return String(v || '').trim();
}

let options = parseCliArgs([]);
let provider = null;
let ComicListScraper = null;
let ComicDetailScraper = null;
let ChapterScraper = null;

// =============================================
// Statistics Tracking
// =============================================

const stats = {
  startTime: null,
  endTime: null,
  comics: {
    scanned: 0,
    updated: 0,
    newChapters: 0,
    failed: 0
  },
  chapters: {
    new: 0,
    skipped: 0,
    failed: 0
  },
  images: {
    inserted: 0,
    failed: 0
  }
};

// =============================================
// Main Functions
// =============================================

/**
 * Process and sync chapters for a comic
 * Uses syncChapters to find and insert ALL missing chapters (not just new ones)
 * This fixes the issue of skipped chapters in the middle
 */
async function processNewChapters(comicId, chapters, comicParam, source = options.source) {
  if (!comicId) return 0;
  
  // Use syncChapters to find and insert ALL missing chapters
  // This handles both new chapters AND previously missed chapters
  const syncResult = await ChapterService.syncChapters(comicId, chapters, { source });
  
  if (syncResult.missingCount === 0) {
    return 0;
  }
  
  // Log what was found
  logger.info(`[${comicParam}] Found ${syncResult.missingCount} missing chapters (synced: ${syncResult.insertedCount})`);
  
  // Process images for newly inserted chapters
  if (!options.skipImages && !options.dryRun && syncResult.insertedCount > 0) {
    const targetChapters = Array.isArray(syncResult.insertedChapters) && syncResult.insertedChapters.length > 0
      ? syncResult.insertedChapters
      : (await ChapterService.getByComicId(comicId)).filter(ch => !ch.source || ch.source === source);

    for (const chapterData of targetChapters) {
      const hasImages = await ImageService.hasImages(chapterData.id);
      if (!hasImages) {
        await processChapterImages(chapterData.id, getChapterTarget(chapterData), chapterData.param, comicParam);
      }
    }
  }
  
  stats.chapters.new += syncResult.insertedCount;
  
  return syncResult.insertedCount;
}

/**
 * Scrape and save images for a chapter
 */
async function processChapterImages(chapterId, chapterTarget, displayParam = chapterTarget, comicParam = null) {
  if (options.skipImages || options.dryRun) {
    return;
  }
  
  try {
    // Scrape images
    const chapterData = await ChapterScraper.scrape(chapterTarget, {
      comicParam,
      chapterParam: displayParam
    });
    
    if (chapterData.images.length === 0) {
      logger.warn(`No images found for ${displayParam}`);
      return;
    }
    
    // Save to database
    const result = await ImageService.bulkInsert(chapterId, chapterData.images);
    stats.images.inserted += result.inserted;
    
    logger.debug(`Saved ${result.inserted} images for ${displayParam}`);
    
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      throw error;
    }
    logger.warn(`Failed to process images for ${displayParam}: ${error.message}`);
    stats.images.failed++;
  }
}

/**
 * Check and update a single comic
 * Always updates metadata for ongoing comics to keep them fresh
 */
async function updateComic(comic) {
  try {
    const detailTarget = getDetailTarget(comic);

    // Scrape fresh details
    const detail = await ComicDetailScraper.scrape(detailTarget);
    const source = detail.source || options.source;
    const sourceId = detail.sourceId || comic.sourceId || comic.source_id || null;

    if (options.dryRun) {
      logger.info(`[DRY RUN] [${source}] Would process comic: ${detail.title} (${detail.chapters.length} chapters)`);
      stats.comics.scanned++;
      return;
    }

    // Get existing comic across providers (komik_source -> source_id -> exact param)
    const found = await ComicService.findExistingAcrossProviders({
      source,
      sourceId,
      param: detail.param
    });
    
    if (found) {
      const existing = found.comic;
      // Comic exists - smart update respecting primary vs secondary ownership
      const updateResult = await ComicService.smartUpdate(
        existing,
        {
          title: detail.title,
          thumbnail: detail.thumbnail,
          description: detail.description,
          synopsis: detail.synopsis,
          genres: detail.genres,
          latestChapter: detail.latestChapter,
          status: detail.status,
          author: detail.author,
          comicType: detail.comicType,
          source,
          sourceId,
          url: detail.url || null
        },
        {
          isPrimary: found.isPrimary,
          source,
          sourceId,
          sourceUrl: detail.url || null
        }
      );
      
      if (updateResult.updated) {
        stats.comics.updated++;
        logger.debug(`Metadata updated for ${existing.param}: ${updateResult.changes.join(', ')}`);
      }
      
      // Check for new chapters
      const newChapterCount = await processNewChapters(
        existing.id, 
        detail.chapters, 
        existing.param,
        source
      );
      
      if (newChapterCount > 0) {
        stats.comics.newChapters++;
      }
      
    } else {
      // New comic - insert everything
      logger.info(`New comic found [${source}]: ${detail.title}`);
      
      const result = await ComicService.insert({
        param: detail.param,
        title: detail.title,
        thumbnail: detail.thumbnail,
        description: detail.description,
        synopsis: detail.synopsis,
        genres: detail.genres,
        latestChapter: detail.latestChapter,
        status: detail.status || 'Ongoing',
        author: detail.author,
        comicType: detail.comicType || 'Manga',
        source,
        sourceId,
        url: detail.url || null
      });
      
      if (result.insertId) {
        // Insert all chapters for new comic
        for (const chapter of detail.chapters) {
          try {
            const chResult = await ChapterService.insert({
              comicId: result.insertId,
              param: chapter.param,
              sourceId: chapter.sourceId || null,
              source,
              number: chapter.number ?? chapter.chapterNumber ?? chapter.chapter_number ?? null,
              label: chapter.label,
              releaseDate: chapter.releaseDate
            });
            
            if (chResult.insertId && !options.skipImages) {
              await processChapterImages(chResult.insertId, getChapterTarget(chapter), chapter.param, result.param || detail.param);
            }
            
            stats.chapters.new++;
            await delayBetweenChapters();
            
          } catch (error) {
            if (isProxyExhaustedError(error)) {
              throw error;
            }
            stats.chapters.failed++;
          }
        }
        
        stats.comics.updated++;
        stats.comics.newChapters++;
      }
    }
    
    stats.comics.scanned++;
    
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      throw error;
    }
    logger.warn(`Failed to update comic ${comic.param}: ${error.message}`);
    stats.comics.failed++;
  }
}

// =============================================
// Main Execution
// =============================================

function printHelp() {
  console.log(`
AF-Komik Periodic Scraper

Usage:
  node scrap-latest.js [options]

Options:
  --source <name>            Scraper source: ${getSupportedSources().join(' | ')} (default: ${DEFAULT_SOURCE})
  --pages <n>                Number of pages to scan (default: ${config.limits.latestPageLimit})
  --limit <n>                Maximum comics to process (default: ${config.limits.latestComicLimit})
  --skip-images              Only update chapters, skip image scraping
  --update-ongoing           Also check ongoing comics not recently scraped
  --ongoing-limit <n>        How many ongoing comics to update (default: 50)
  --ongoing-hours <n>        Update comics not scraped in N hours (default: 24)
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable; prefer --proxy-file for passwords)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --dry-run                  Parse but don't save to database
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
    provider = getProvider(options.source);
    ComicListScraper = provider.ComicListScraper;
    ComicDetailScraper = provider.ComicDetailScraper;
    ChapterScraper = provider.ChapterScraper;

    proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(1);
  } catch (err) {
    logger.error(`Configuration/proxy error: ${err.message}`);
    logger.close();
    process.exit(EXIT_CODE_ERROR);
  }

  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const userAgent = envUa || config.http.userAgent;

  logger.separator(`AF-KOMIK PERIODIC SCRAPER (${provider.label.toUpperCase()})`);
  logger.info(`Starting periodic update from source: ${options.source}...`);
  logger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  logger.info(`Options: source=${options.source}, pages=${options.pages}, limit=${options.limit}, dryRun=${options.dryRun}`);
  if (options.updateOngoing) {
    logger.info(`Ongoing update: limit=${options.ongoingLimit}, hours=${options.ongoingHours}`);
  }
  
  stats.startTime = new Date();
  let exitCode = 0;
  
  try {
    // Initialize database connection
    if (!options.dryRun) {
      await db.initializePool();
      logger.info('Database connection established');
      
      // Run migrations to ensure schema is up to date
      await db.runMigrations();
    }

    let total = 0;
    await runWithBranchContext(
      { branchId: 1, proxyManager, userAgent },
      async () => {
        // ========================================
        // Phase 1: Get Latest Comics
        // ========================================
        logger.separator('Phase 1: Scanning Latest Updates');
        const latestComics = await ComicListScraper.scrapeLatest(options.pages);
        const comicsToProcess = latestComics.slice(0, options.limit);
        logger.info(`Found ${latestComics.length} comics, processing ${comicsToProcess.length}`);

        // ========================================
        // Phase 2: Update Comics from Latest
        // ========================================
        logger.separator('Phase 2: Updating Comics from Latest');
        total = comicsToProcess.length;

        for (let i = 0; i < total; i++) {
          const comic = comicsToProcess[i];
          logger.progress('Update', i + 1, total, comic.param);
          await updateComic(comic);
          if (i < total - 1) {
            await delayBetweenComics();
          }
        }

        // ========================================
        // Phase 3: Update Ongoing Comics (Optional)
        // ========================================
        if (options.updateOngoing && !options.dryRun) {
          logger.separator('Phase 3: Updating Ongoing Comics');
          const ongoingComics = await ComicService.getOngoingNeedingUpdate(
            options.ongoingLimit,
            options.ongoingHours,
            options.source
          );
          const processedKeys = new Set(comicsToProcess.map(c => getDetailTarget(c) || c.param));
          const remainingOngoing = ongoingComics.filter(c => !processedKeys.has(getDetailTarget(c) || c.param));
          logger.info(`Found ${ongoingComics.length} ongoing comics needing update, ${remainingOngoing.length} not yet processed`);

          const ongoingTotal = remainingOngoing.length;
          for (let i = 0; i < ongoingTotal; i++) {
            const comic = remainingOngoing[i];
            logger.progress('Ongoing', i + 1, ongoingTotal, comic.param);
            await updateComic(comic);
            if (i < ongoingTotal - 1) {
              await delayBetweenComics();
            }
          }
        }
      }
    );
    
    // ========================================
    // Phase 4: Summary
    // ========================================
    
    stats.endTime = new Date();
    const duration = (stats.endTime - stats.startTime) / 1000;
    
    logger.separator('UPDATE COMPLETE');
    logger.info(`Duration: ${Math.round(duration)} seconds`);
    logger.info('');
    logger.info('Comics:');
    logger.info(`  Scanned:        ${stats.comics.scanned}`);
    logger.info(`  Metadata Updated: ${stats.comics.updated}`);
    logger.info(`  With New Ch:    ${stats.comics.newChapters}`);
    logger.info(`  Failed:         ${stats.comics.failed}`);
    logger.info('');
    logger.info('Chapters:');
    logger.info(`  New:            ${stats.chapters.new}`);
    logger.info(`  Skipped:        ${stats.chapters.skipped}`);
    logger.info(`  Failed:         ${stats.chapters.failed}`);
    logger.info('');
    logger.info('Images:');
    logger.info(`  Inserted:       ${stats.images.inserted}`);
    logger.info(`  Failed:         ${stats.images.failed}`);
    
    // Exit with error if too many failures
    const totalFailures = stats.comics.failed + stats.chapters.failed + stats.images.failed;
    if (totalFailures > total * 0.5) {
      logger.warn('High failure rate detected - check website accessibility');
      exitCode = EXIT_CODE_ERROR;
    }
    
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      logger.error(`Proxy pool exhausted — halting safely without falling back to direct IP: ${error.message}`);
      exitCode = EXIT_CODE_PROXY_HALT;
    } else {
      logger.error(`Scraper failed: ${error.message}`);
      logger.error(error.stack);
      exitCode = EXIT_CODE_ERROR;
    }
  } finally {
    // Close database connection
    if (!options.dryRun) {
      await db.closePool();
    }
    logger.close();
  }

  process.exit(exitCode);
}

// Run the scraper when invoked directly
if (require.main === module) {
  main().catch(error => {
    console.error('Fatal error:', error);
    process.exit(EXIT_CODE_ERROR);
  });
}

module.exports = { parseCliArgs };
