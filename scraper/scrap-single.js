#!/usr/bin/env node

/**
 * ===========================================
 * AF-Komik Scraper - Single Comic Scraper
 * ===========================================
 *
 * Scraper for a single comic by parameter, UUID, URL, or search query.
 * Supports multiple sources (komiku, shinigami).
 *
 * Usage:
 *   node scrap-single.js <comic-param-or-id> [options]
 *
 * Options:
 *   --source <name>     Scraper source: komiku | shinigami (default: komiku)
 *   --skip-chapters     Only scrape comic metadata, skip chapters
 *   --skip-images       Only scrape comics and chapters, skip images
 *   --dry-run           Parse but don't save to database
 *   --help              Show help
 */

const path = require('path');

// Load environment variables
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const config = require('./config/scraper.config');
const logger = require('./config/logger');
const db = require('./config/db');
const { delayBetweenChapters } = require('./utils/delay');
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
  getChapterTarget
} = require('./scrapers/providerFactory');

// Services
const ComicService = require('./services/comic.service');
const ChapterService = require('./services/chapter.service');
const ImageService = require('./services/image.service');

/**
 * Parse command line arguments
 */
function parseArgs(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.length === 0) {
    console.log(`
AF-Komik Single Comic Scraper
==============================

Usage: node scrap-single.js <comic-param-or-id> [options]

Arguments:
  comic-param-or-id   Komiku slug (e.g., "one-piece"), Shinigami UUID/URL,
                      existing DB slug, or search query

Options:
  --source <name>            Scraper source: ${getSupportedSources().join(' | ')} (default: ${DEFAULT_SOURCE})
  --skip-chapters            Only scrape comic metadata, skip chapters
  --skip-images              Only scrape comics and chapters, skip images
  --proxy-mode <mode>        ${ALLOWED_PROXY_MODES.join(' | ')} (default: off)
  --proxy-file <path>        JSON runtime config or plain-text Webshare proxy list
  --proxy <url>              Add proxy entry (repeatable; prefer --proxy-file for passwords)
  --default-protocol <proto> Default protocol for bare Webshare ip:port:user:pass (default: http)
  --max-proxy-failures <n>   Consecutive failures before cooldown/hot-swap (default: 3)
  --proxy-cooldown <min>     Cooldown duration in minutes (default: 10)
  --dry-run                  Parse but don't save to database
  --help                     Show this help

Examples:
  node scrap-single.js one-piece
  node scrap-single.js --source shinigami <manga-uuid>
  node scrap-single.js --source shinigami "solo leveling" --dry-run
    `);
    process.exit(0);
  }

  let source = DEFAULT_SOURCE;
  let comicParam = null;
  let skipChapters = false;
  let skipImages = false;
  let dryRun = false;
  let proxyMode = 'off';
  let branchesPerProxy = 1;
  let proxyFile = null;
  const proxies = [];
  let defaultProtocol = 'http';
  let maxProxyFailures = 3;
  let proxyCooldown = 10;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--source' && argv[i + 1]) {
      source = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--source=')) {
      source = arg.slice('--source='.length).trim().toLowerCase();
    } else if (arg === '--skip-chapters') {
      skipChapters = true;
    } else if (arg === '--skip-images') {
      skipImages = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--proxy-mode' && argv[i + 1]) {
      proxyMode = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--proxy-mode=')) {
      proxyMode = arg.slice('--proxy-mode='.length).trim().toLowerCase();
    } else if (arg === '--proxy-file' && argv[i + 1]) {
      proxyFile = argv[++i];
    } else if (arg.startsWith('--proxy-file=')) {
      proxyFile = arg.slice('--proxy-file='.length);
    } else if (arg === '--proxy' && argv[i + 1]) {
      proxies.push(argv[++i]);
    } else if (arg.startsWith('--proxy=')) {
      proxies.push(arg.slice('--proxy='.length));
    } else if (arg === '--default-protocol' && argv[i + 1]) {
      defaultProtocol = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--default-protocol=')) {
      defaultProtocol = arg.slice('--default-protocol='.length).trim().toLowerCase();
    } else if (arg === '--max-proxy-failures' && argv[i + 1]) {
      maxProxyFailures = Math.max(1, parseInt(argv[++i], 10) || 3);
    } else if (arg.startsWith('--max-proxy-failures=')) {
      maxProxyFailures = Math.max(1, parseInt(arg.slice('--max-proxy-failures='.length), 10) || 3);
    } else if (arg === '--proxy-cooldown' && argv[i + 1]) {
      proxyCooldown = Math.max(1, parseInt(argv[++i], 10) || 10);
    } else if (arg.startsWith('--proxy-cooldown=')) {
      proxyCooldown = Math.max(1, parseInt(arg.slice('--proxy-cooldown='.length), 10) || 10);
    } else if (!arg.startsWith('--') && !comicParam) {
      comicParam = arg;
    }
  }

  if (!comicParam) {
    console.error('Error: Comic parameter or ID is required');
    console.error('Usage: node scrap-single.js <comic-param-or-id> [--source komiku|shinigami]');
    process.exit(1);
  }

  // Validate source early
  getProvider(source);

  return {
    source,
    comicParam,
    skipChapters,
    skipImages,
    dryRun,
    proxyMode,
    branchesPerProxy,
    proxyFile,
    proxies,
    defaultProtocol,
    maxProxyFailures,
    proxyCooldown
  };
}

/**
 * Resolve Shinigami scrape target from UUID, URL, existing DB slug, or search query.
 */
async function resolveShinigamiTarget(input, provider, dryRun) {
  const { isUuid, extractShinigamiId } = provider.http;
  const trimmed = String(input || '').trim();

  // Direct UUID or Shinigami URL containing /series/<id>
  if (isUuid(trimmed) || /\/series\//i.test(trimmed)) {
    return extractShinigamiId(trimmed);
  }

  // Check if it matches an existing Shinigami comic slug in DB
  if (!dryRun) {
    const existing = await ComicService.getByParam(trimmed);
    if (existing && existing.source === 'shinigami' && existing.source_id) {
      logger.info(`Resolved slug "${trimmed}" to Shinigami ID: ${existing.source_id}`);
      return existing.source_id;
    }
  }

  // Fallback: search Shinigami API by title/keyword
  logger.info(`Searching Shinigami for: "${trimmed}"...`);
  const results = await provider.ComicListScraper.search(trimmed, 10);
  if (!results || results.length === 0) {
    throw new Error(`No Shinigami comic found matching "${trimmed}"`);
  }

  const lower = trimmed.toLowerCase();
  const bestMatch = results.find(c => c.title.toLowerCase() === lower || c.param === lower) || results[0];
  logger.info(`Matched "${bestMatch.title}" (ID: ${bestMatch.sourceId})`);
  return bestMatch.sourceId;
}

/**
 * Scrape a single comic
 */
async function scrapeSingleComic(comicParam, options = {}) {
  const {
    source = DEFAULT_SOURCE,
    skipChapters = false,
    skipImages = false,
    dryRun = false
  } = options;

  const provider = getProvider(source);
  const { ComicDetailScraper, ChapterScraper } = provider;

  const proxyManager = options.proxyManager || loadProxyManagerFromOptions(options);
  proxyManager.validateForBranches(1);
  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const userAgent = envUa || config.http.userAgent;

  logger.info('============================================');
  logger.info('Single Comic Scraper Started');
  logger.info(`Source: ${provider.label} (${source})`);
  logger.info(`Target: ${comicParam}`);
  logger.info(`Proxy mode: ${proxyManager.mode} (${proxyManager.entries.length} proxies configured)`);
  logger.info(`Options: skipChapters=${skipChapters}, skipImages=${skipImages}, dryRun=${dryRun}`);
  logger.info('============================================');

  const stats = {
    comic: { updated: 0, inserted: 0, skipped: 0, failed: 0 },
    chapters: { updated: 0, inserted: 0, skipped: 0, failed: 0 },
    images: { inserted: 0, skipped: 0, failed: 0 }
  };

  try {
    // Initialize DB pool when not dry-run
    if (!dryRun) {
      await db.initializePool();
      await db.runMigrations();
    }

    return await runWithBranchContext(
      { branchId: 1, proxyManager, userAgent },
      async () => {
    // ========================================
    // STEP 1: Resolve target & scrape detail
    // ========================================
    logger.info(`\n[1/3] Scraping comic detail: ${comicParam}`);

    let target = comicParam;
    if (source === 'shinigami') {
      target = await resolveShinigamiTarget(comicParam, provider, dryRun);
    }

    let comicData;
    try {
      comicData = await ComicDetailScraper.scrape(target);

      if (!comicData || !comicData.title) {
        logger.error(`Failed to scrape comic: ${comicParam} - No data returned`);
        stats.comic.failed++;
        return stats;
      }

      logger.info(`✓ Scraped: ${comicData.title}`);
      logger.info(`  Slug: ${comicData.param}`);
      logger.info(`  Chapters found: ${comicData.chapters ? comicData.chapters.length : 0}`);
    } catch (error) {
      if (isProxyExhaustedError(error)) {
        throw error;
      }
      logger.error(`Failed to scrape comic ${comicParam}: ${error.message}`);
      stats.comic.failed++;
      return stats;
    }

    // ========================================
    // STEP 2: Save Comic to Database
    // ========================================
    let comicId;
    const comicSource = comicData.source || source;
    const comicSourceId = comicData.sourceId || null;

    if (!dryRun) {
      try {
        const found = await ComicService.findExistingAcrossProviders({
          source: comicSource,
          sourceId: comicSourceId,
          param: comicData.param
        });

        if (found) {
          const existingComic = found.comic;
          await ComicService.smartUpdate(
            existingComic,
            {
              title: comicData.title,
              thumbnail: comicData.thumbnail,
              description: comicData.description,
              synopsis: comicData.synopsis,
              genres: comicData.genres,
              latestChapter: comicData.latestChapter,
              status: comicData.status,
              author: comicData.author,
              comicType: comicData.comicType,
              source: comicSource,
              sourceId: comicSourceId,
              url: comicData.url || null
            },
            {
              isPrimary: found.isPrimary,
              source: comicSource,
              sourceId: comicSourceId,
              sourceUrl: comicData.url || null
            }
          );

          comicId = existingComic.id;
          stats.comic.updated++;
          logger.info(`✓ Updated comic in database (${found.isPrimary ? 'primary' : 'secondary'}): ${existingComic.param} (ID: ${comicId})`);
        } else {
          const insertResult = await ComicService.insert({
            param: comicData.param,
            title: comicData.title,
            thumbnail: comicData.thumbnail,
            description: comicData.description,
            synopsis: comicData.synopsis,
            genres: comicData.genres,
            latestChapter: comicData.latestChapter,
            status: comicData.status,
            author: comicData.author,
            comicType: comicData.comicType,
            source: comicSource,
            sourceId: comicSourceId,
            url: comicData.url || null
          });

          comicId = insertResult.insertId;
          if (!comicId) {
            throw new Error(`Insert did not return a comic ID for ${comicData.param}`);
          }
          stats.comic.inserted++;
          logger.info(`✓ Inserted new comic to database: ${insertResult.param || comicData.param} (ID: ${comicId})`);
        }
      } catch (error) {
        logger.error(`Failed to save comic to database: ${error.message}`);
        stats.comic.failed++;
        return stats;
      }
    } else {
      logger.info('[DRY RUN] Would save comic to database');
      comicId = 1;
    }

    // ========================================
    // STEP 3: Scrape Chapters (if not skipped)
    // ========================================
    if (skipChapters) {
      logger.info('\n[2/3] Skipping chapters (--skip-chapters)');
    } else if (!comicData.chapters || comicData.chapters.length === 0) {
      logger.info('\n[2/3] No chapters found for this comic');
    } else {
      logger.info(`\n[2/3] Processing ${comicData.chapters.length} chapters`);

      const existingKeys = !dryRun
        ? await ChapterService.getExistingChapterKeys(comicId)
        : null;

      for (let i = 0; i < comicData.chapters.length; i++) {
        const chapterInfo = comicData.chapters[i];
        const chapterNum = i + 1;
        const chapterTarget = getChapterTarget(chapterInfo);
        const explicitChNumber = chapterInfo.number ?? chapterInfo.chapterNumber ?? chapterInfo.chapter_number ?? null;
        const canonicalChNumber = ChapterService.extractChapterNumber(chapterInfo.label, chapterInfo.param, explicitChNumber);
        const canonicalChKey = ChapterService.toChapterNumberKey(canonicalChNumber);

        logger.info(`\n  [${chapterNum}/${comicData.chapters.length}] ${chapterInfo.label} (${chapterInfo.param})`);

        try {
          let existingChapter = null;

          if (!dryRun) {
            if (chapterInfo.sourceId && existingKeys.sourceIds.has(chapterInfo.sourceId)) {
              existingChapter = await ChapterService.getBySourceId(comicId, chapterInfo.sourceId);
            }
            if (!existingChapter && existingKeys.params.has(chapterInfo.param)) {
              existingChapter = await ChapterService.getByParam(comicId, chapterInfo.param);
            }
            if (!existingChapter && canonicalChKey !== null && existingKeys.numbers.has(canonicalChKey)) {
              existingChapter = await ChapterService.getByChapterNumber(comicId, canonicalChNumber);
            }

            if (existingChapter) {
              stats.chapters.skipped++;
              logger.info(`    ↷ Chapter already exists, skipping`);

              if (skipImages) {
                continue;
              }

              const existingImages = await ImageService.getByChapterId(existingChapter.id);
              if (existingImages && existingImages.length > 0) {
                stats.images.skipped += existingImages.length;
                logger.info(`    ↷ Chapter has ${existingImages.length} images, skipping`);
                continue;
              }

              if (existingChapter.source && existingChapter.source !== comicSource) {
                logger.info(`    ↷ Existing imageless chapter belongs to "${existingChapter.source}", skipping backfill from "${comicSource}"`);
                continue;
              }

              logger.info(`    ⚠ Chapter exists but has no images, scraping...`);
            }
          }

          // Scrape chapter images (unless skipImages is true and chapter is new)
          let chapterData = null;
          if (!skipImages) {
            try {
              chapterData = await ChapterScraper.scrape(chapterTarget, {
                comicParam: comicData.param,
                chapterParam: chapterInfo.param
              });

              if (!chapterData || !chapterData.images || chapterData.images.length === 0) {
                logger.warn(`    ⚠ No images found for chapter ${chapterInfo.param}`);
                stats.chapters.failed++;
                continue;
              }

              logger.info(`    ✓ Scraped ${chapterData.images.length} images`);
            } catch (error) {
              if (isProxyExhaustedError(error)) {
                throw error;
              }
              logger.error(`    ✗ Failed to scrape chapter: ${error.message}`);
              stats.chapters.failed++;
              continue;
            }
          }

          // Save chapter to database
          let chapterId;
          if (!dryRun) {
            if (existingChapter) {
              chapterId = existingChapter.id;
            } else {
              const chResult = await ChapterService.insert({
                comicId,
                param: chapterInfo.param,
                sourceId: chapterInfo.sourceId || null,
                source: comicSource,
                number: explicitChNumber,
                label: chapterInfo.label,
                releaseDate: chapterInfo.releaseDate || new Date()
              });

              chapterId = chResult.insertId;
              if (!chapterId) {
                const retryExisting = await ChapterService.getByParam(comicId, chapterInfo.param);
                chapterId = retryExisting ? retryExisting.id : null;
              } else {
                existingKeys.params.add(chapterInfo.param);
                if (chapterInfo.sourceId) existingKeys.sourceIds.add(chapterInfo.sourceId);
                if (canonicalChKey !== null) existingKeys.numbers.add(canonicalChKey);
                stats.chapters.inserted++;
                logger.info(`    ✓ Inserted chapter (ID: ${chapterId})`);
              }
            }
          } else {
            const imgCount = chapterData?.images?.length || 0;
            logger.info(`    [DRY RUN] Would save chapter${skipImages ? '' : ` and ${imgCount} images`}`);
            stats.chapters.inserted++;
            stats.images.inserted += imgCount;
            continue;
          }

          // Save images (if not skipped)
          if (!skipImages && chapterId && chapterData?.images?.length > 0) {
            const existingImages = await ImageService.getByChapterId(chapterId);
            if (existingImages && existingImages.length > 0) {
              stats.images.skipped += existingImages.length;
              logger.info(`    ↷ Chapter already has ${existingImages.length} images, skipping`);
            } else {
              const imgResult = await ImageService.bulkInsert(chapterId, chapterData.images);
              stats.images.inserted += imgResult.inserted;
              logger.info(`    ✓ Inserted ${imgResult.inserted} images`);
            }
          }

          if (chapterNum < comicData.chapters.length) {
            await delayBetweenChapters();
          }
        } catch (error) {
          if (isProxyExhaustedError(error)) {
            throw error;
          }
          logger.error(`    ✗ Error processing chapter: ${error.message}`);
          stats.chapters.failed++;
        }
      }
    }

    // ========================================
    // Final Summary
    // ========================================
    logger.info('\n============================================');
    logger.info('Single Comic Scraper Completed');
    logger.info('============================================');
    logger.info(`Source: ${source}`);
    logger.info(`Comic:  ${comicData.title} (${comicData.param})`);
    logger.info(`\nStatistics:`);
    logger.info(`  Comics:   inserted=${stats.comic.inserted}, updated=${stats.comic.updated}, failed=${stats.comic.failed}`);
    logger.info(`  Chapters: inserted=${stats.chapters.inserted}, skipped=${stats.chapters.skipped}, failed=${stats.chapters.failed}`);
    logger.info(`  Images:   inserted=${stats.images.inserted}, skipped=${stats.images.skipped}, failed=${stats.images.failed}`);
    logger.info('============================================');

    return stats;
      }
    );
  } catch (error) {
    logger.error(`Fatal error in single comic scraper: ${error.message}`);
    throw error;
  } finally {
    if (!dryRun) {
      await db.closePool();
    }
  }
}

/**
 * Main execution
 */
async function main() {
  const options = parseArgs();
  let exitCode = 0;

  try {
    const proxyManager = loadProxyManagerFromOptions(options);
    proxyManager.validateForBranches(1);
    await scrapeSingleComic(options.comicParam, { ...options, proxyManager });
    exitCode = 0;
  } catch (error) {
    if (isProxyExhaustedError(error)) {
      logger.error(`Proxy pool exhausted — halting safely without falling back to direct IP: ${error.message}`);
      exitCode = EXIT_CODE_PROXY_HALT;
    } else {
      logger.error(`Scraper failed: ${error.message}`);
      exitCode = EXIT_CODE_ERROR;
    }
  } finally {
    logger.close();
  }

  process.exit(exitCode);
}

if (require.main === module) {
  main();
}

module.exports = { scrapeSingleComic, parseArgs };
