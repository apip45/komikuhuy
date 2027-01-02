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

const args = process.argv.slice(2);

const options = {
  source: DEFAULT_SOURCE,
  pages: config.limits.latestPageLimit,
  limit: config.limits.latestComicLimit,
  skipImages: false,
  dryRun: false,
  updateOngoing: false,  // Also update ongoing comics that haven't been scraped recently
  ongoingLimit: 50,      // How many ongoing comics to update
  ongoingHours: 24       // Update comics not scraped in this many hours
};

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  
  if (arg === '--source' && args[i + 1]) {
    options.source = args[++i].trim().toLowerCase();
  } else if (arg.startsWith('--source=')) {
    options.source = arg.slice('--source='.length).trim().toLowerCase();
  } else if (arg === '--pages' && args[i + 1]) {
    options.pages = parseInt(args[++i]) || 10;
  } else if (arg === '--limit' && args[i + 1]) {
    options.limit = parseInt(args[++i]) || 100;
  } else if (arg === '--skip-images') {
    options.skipImages = true;
  } else if (arg === '--dry-run') {
    options.dryRun = true;
  } else if (arg === '--update-ongoing') {
    options.updateOngoing = true;
  } else if (arg === '--ongoing-limit' && args[i + 1]) {
    options.ongoingLimit = parseInt(args[++i]) || 50;
  } else if (arg === '--ongoing-hours' && args[i + 1]) {
    options.ongoingHours = parseInt(args[++i]) || 24;
  } else if (arg === '--help') {
    console.log(`
AF-Komik Periodic Scraper

Usage:
  node scrap-latest.js [options]

Options:
  --source <name>        Scraper source: ${getSupportedSources().join(' | ')} (default: ${DEFAULT_SOURCE})
  --pages <n>            Number of pages to scan (default: ${config.limits.latestPageLimit})
  --limit <n>            Maximum comics to process (default: ${config.limits.latestComicLimit})
  --skip-images          Only update chapters, skip image scraping
  --update-ongoing       Also check ongoing comics not recently scraped
  --ongoing-limit <n>    How many ongoing comics to update (default: 50)
  --ongoing-hours <n>    Update comics not scraped in N hours (default: 24)
  --dry-run              Parse but don't save to database
  --help              Show help
    `);
    process.exit(0);
  }
}

const provider = getProvider(options.source);
const { ComicListScraper, ComicDetailScraper, ChapterScraper } = provider;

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
            stats.chapters.failed++;
          }
        }
        
        stats.comics.updated++;
        stats.comics.newChapters++;
      }
    }
    
    stats.comics.scanned++;
    
  } catch (error) {
    logger.warn(`Failed to update comic ${comic.param}: ${error.message}`);
    stats.comics.failed++;
  }
}

// =============================================
// Main Execution
// =============================================

async function main() {
  logger.separator(`AF-KOMIK PERIODIC SCRAPER (${provider.label.toUpperCase()})`);
  logger.info(`Starting periodic update from source: ${options.source}...`);
  logger.info(`Options: source=${options.source}, pages=${options.pages}, limit=${options.limit}, dryRun=${options.dryRun}`);
  if (options.updateOngoing) {
    logger.info(`Ongoing update: limit=${options.ongoingLimit}, hours=${options.ongoingHours}`);
  }
  
  stats.startTime = new Date();
  
  try {
    // Initialize database connection
    if (!options.dryRun) {
      await db.initializePool();
      logger.info('Database connection established');
      
      // Run migrations to ensure schema is up to date
      await db.runMigrations();
    }
    
    // ========================================
    // Phase 1: Get Latest Comics
    // ========================================
    
    logger.separator('Phase 1: Scanning Latest Updates');
    
    const latestComics = await ComicListScraper.scrapeLatest(options.pages);
    
    // Apply limit
    const comicsToProcess = latestComics.slice(0, options.limit);
    
    logger.info(`Found ${latestComics.length} comics, processing ${comicsToProcess.length}`);
    
    // ========================================
    // Phase 2: Update Comics from Latest
    // ========================================
    
    logger.separator('Phase 2: Updating Comics from Latest');
    
    const total = comicsToProcess.length;
    
    for (let i = 0; i < total; i++) {
      const comic = comicsToProcess[i];
      
      logger.progress('Update', i + 1, total, comic.param);
      
      await updateComic(comic);
      
      // Delay between comics
      if (i < total - 1) {
        await delayBetweenComics();
      }
    }
    
    // ========================================
    // Phase 3: Update Ongoing Comics (Optional)
    // ========================================
    
    if (options.updateOngoing && !options.dryRun) {
      logger.separator('Phase 3: Updating Ongoing Comics');
      
      // Get ongoing comics that haven't been scraped recently (scoped to selected source)
      const ongoingComics = await ComicService.getOngoingNeedingUpdate(
        options.ongoingLimit, 
        options.ongoingHours,
        options.source
      );
      
      // Filter out comics we already processed
      const processedKeys = new Set(comicsToProcess.map(c => getDetailTarget(c) || c.param));
      const remainingOngoing = ongoingComics.filter(c => !processedKeys.has(getDetailTarget(c) || c.param));
      
      logger.info(`Found ${ongoingComics.length} ongoing comics needing update, ${remainingOngoing.length} not yet processed`);
      
      const ongoingTotal = remainingOngoing.length;
      
      for (let i = 0; i < ongoingTotal; i++) {
        const comic = remainingOngoing[i];
        
        logger.progress('Ongoing', i + 1, ongoingTotal, comic.param);
        
        await updateComic(comic);
        
        // Delay between comics
        if (i < ongoingTotal - 1) {
          await delayBetweenComics();
        }
      }
    }
    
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
      process.exit(1);
    }
    
  } catch (error) {
    logger.error(`Scraper failed: ${error.message}`);
    logger.error(error.stack);
    process.exit(1);
  } finally {
    // Close database connection
    if (!options.dryRun) {
      await db.closePool();
    }
    logger.close();
  }
}

// Run the scraper
main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});
