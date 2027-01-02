/**
 * ===========================================
 * AF-Komik Scraper - Full Scrape Queue Coordinator
 * ===========================================
 *
 * Single-process multi-branch coordinator using a Dynamic Page Queue (`queue`)
 * and 4-layer anti-skip protection:
 * 1. Page lease & partial-page comic checkpoints (`partialPages`)
 * 2. Anti-premature EOF (requires explicit hasNext=false or 2 consecutive empty pages)
 * 3. Always checks chapters missing images (fixes interrupted comic skips)
 * 4. Cross-branch dedupe + dead-letter ledger (`failedPages`, `failedComics`, `failedChapters`)
 *
 * On ProxyExhaustedError or SIGINT/SIGTERM, performs a graceful halt with an
 * atomic v2 progress checkpoint so scraping can resume seamlessly with new
 * proxies or Direct mode (`proxy off`).
 */

const fs = require('fs');
const path = require('path');
const config = require('../config/scraper.config');
const defaultLogger = require('../config/logger');
const { runWithBranchContext } = require('./branchContext');
const {
  delayBetweenComics: defaultDelayBetweenComics,
  delayBetweenChapters: defaultDelayBetweenChapters,
  delayBetweenPages: defaultDelayBetweenPages
} = require('./delay');

const EXIT_CODE_SUCCESS = 0;
const EXIT_CODE_ERROR = 1;
const EXIT_CODE_PROXY_HALT = 2;

const DEFAULT_MAX_BRANCHES = 5;
const DEFAULT_BRANCHES = 2;

/**
 * Resolve maximum allowed branches from SCRAPER_MAX_BRANCHES env var.
 * Defaults to 5.
 *
 * @param {number|string} [override]
 * @returns {number}
 */
const resolveMaxBranches = (override) => {
  const raw = override !== undefined && override !== null && override !== ''
    ? override
    : process.env.SCRAPER_MAX_BRANCHES;
  const parsed = parseInt(raw, 10);
  if (!Number.isInteger(parsed) || Number.isNaN(parsed) || parsed < 1) {
    return DEFAULT_MAX_BRANCHES;
  }
  return parsed;
};

/**
 * Resolve default branch count from SCRAPER_DEFAULT_BRANCHES env var.
 * Defaults to 2 and clamps to [1, maxBranches].
 *
 * @param {number} [maxBranches]
 * @param {number|string} [override]
 * @returns {number}
 */
const resolveDefaultBranches = (maxBranches = resolveMaxBranches(), override) => {
  const raw = override !== undefined && override !== null && override !== ''
    ? override
    : process.env.SCRAPER_DEFAULT_BRANCHES;
  const parsed = parseInt(raw, 10);
  const base = (!Number.isInteger(parsed) || Number.isNaN(parsed)) ? DEFAULT_BRANCHES : parsed;
  return Math.max(1, Math.min(maxBranches, base));
};

/**
 * Validate requested branch count strictly against [1, maxBranches].
 *
 * @param {number|string} rawBranches
 * @param {number} [maxBranches]
 * @returns {number}
 */
const validateBranchCount = (rawBranches, maxBranches = resolveMaxBranches()) => {
  const parsed = parseInt(rawBranches, 10);
  if (!Number.isInteger(parsed) || Number.isNaN(parsed) || String(rawBranches).trim() !== String(parsed)) {
    throw new Error(`Invalid branch count "${rawBranches}". Must be an integer between 1 and ${maxBranches} (SCRAPER_MAX_BRANCHES=${maxBranches}).`);
  }
  if (parsed < 1 || parsed > maxBranches) {
    throw new Error(`Branch count ${parsed} is out of range. Allowed: 1..${maxBranches} (SCRAPER_MAX_BRANCHES=${maxBranches}).`);
  }
  return parsed;
};

/**
 * Compute stable deduplication key for a comic within a source.
 *
 * @param {string} source
 * @param {Object} comic
 * @returns {string}
 */
const getComicKey = (source, comic) => {
  if (!comic) return `${source}:unknown`;
  if (comic.sourceId) return `${source}:${comic.sourceId}`;
  if (comic.source_id) return `${source}:${comic.source_id}`;
  return `${source}:${comic.param || comic.title || 'unknown'}`;
};

/**
 * Atomically write JSON file via .tmp + rename so checkpoints never corrupt.
 *
 * @param {string} filePath
 * @param {Object} data
 */
const atomicWriteJson = (filePath, data) => {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
};

/**
 * Read and parse JSON progress file safely.
 *
 * @param {string} filePath
 * @returns {Object|null}
 */
const loadProgressFile = (filePath, logger = defaultLogger) => {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (e) {
    logger.warn(`Failed to load progress file ${filePath}: ${e.message}`);
  }
  return null;
};

/**
 * Migrate legacy v1 progress format into v2 structure while preserving v2 fields.
 *
 * @param {Object|null} raw
 * @param {string} source
 * @returns {Object}
 */
const normalizeLoadedProgress = (raw, source) => {
  if (!raw || typeof raw !== 'object') {
    return {
      version: 2,
      source,
      strategy: 'queue',
      lastPage: 0,
      nextPage: 1,
      completedPages: [],
      partialPages: {},
      failedPages: [],
      failedComics: [],
      failedChapters: [],
      branches: {},
      status: 'idle',
      stopReason: null,
      stoppedAt: null,
      lastUpdated: null
    };
  }

  // v2 progress file
  if (raw.version === 2 || Array.isArray(raw.completedPages)) {
    const completedPages = Array.isArray(raw.completedPages)
      ? [...new Set(raw.completedPages.map(n => parseInt(n, 10)).filter(n => n > 0))].sort((a, b) => a - b)
      : [];
    const maxCompleted = completedPages.length > 0 ? completedPages[completedPages.length - 1] : (parseInt(raw.lastPage, 10) || 0);
    const partialPages = (raw.partialPages && typeof raw.partialPages === 'object' && !Array.isArray(raw.partialPages))
      ? raw.partialPages
      : {};

    return {
      version: 2,
      source: raw.source || source,
      strategy: raw.strategy || 'queue',
      lastPage: parseInt(raw.lastPage, 10) || maxCompleted,
      nextPage: Math.max(1, parseInt(raw.nextPage, 10) || (maxCompleted + 1)),
      completedPages,
      partialPages,
      failedPages: Array.isArray(raw.failedPages) ? raw.failedPages : [],
      failedComics: Array.isArray(raw.failedComics) ? raw.failedComics : [],
      failedChapters: Array.isArray(raw.failedChapters) ? raw.failedChapters : [],
      branches: (raw.branches && typeof raw.branches === 'object') ? raw.branches : {},
      status: raw.status || 'in_progress',
      stopReason: raw.stopReason || null,
      stoppedAt: raw.stoppedAt || null,
      lastUpdated: raw.lastUpdated || null
    };
  }

  // Legacy v1 progress file: { lastPage, status, lastUpdated }
  const lastPage = Math.max(0, parseInt(raw.lastPage, 10) || 0);
  const completedPages = [];
  for (let p = 1; p <= lastPage; p++) {
    completedPages.push(p);
  }

  return {
    version: 2,
    source: raw.source || source,
    strategy: 'queue',
    lastPage,
    nextPage: lastPage + 1,
    completedPages,
    partialPages: {},
    failedPages: [],
    failedComics: [],
    failedChapters: [],
    branches: {},
    status: raw.status || 'in_progress',
    stopReason: null,
    stoppedAt: null,
    lastUpdated: raw.lastUpdated || null
  };
};

const isProxyExhaustedError = (err) => Boolean(err && (err.isProxyExhausted || err.code === 'PROXY_EXHAUSTED'));

/**
 * Create a control handle so external signal handlers (SIGINT/SIGTERM) can
 * trigger a graceful halt.
 */
const createCoordinatorControl = () => {
  let stopHandler = null;
  let pendingStopReason = null;

  return {
    requestStop(reason = 'SIGTERM') {
      if (stopHandler) {
        stopHandler(reason);
      } else {
        pendingStopReason = reason;
      }
    },
    _bind(fn) {
      stopHandler = fn;
      if (pendingStopReason) {
        const r = pendingStopReason;
        pendingStopReason = null;
        fn(r);
      }
    }
  };
};

/**
 * Execute a full scrape using a Dynamic Page Queue across 1..SCRAPER_MAX_BRANCHES
 * async workers inside one Node.js process.
 */
const runFullScrapeCoordinator = async ({
  options,
  provider,
  getDetailTarget,
  getChapterTarget,
  services,
  proxyManager = null,
  progressFilePath,
  delays = {},
  userAgents = null,
  logger = defaultLogger,
  control = null
}) => {
  const { ComicListScraper, ComicDetailScraper, ChapterScraper } = provider;
  const { ComicService, ChapterService, ImageService } = services;

  const delayComicsFn = delays.delayBetweenComics || defaultDelayBetweenComics;
  const delayChaptersFn = delays.delayBetweenChapters || defaultDelayBetweenChapters;
  const delayPagesFn = delays.delayBetweenPages || defaultDelayBetweenPages;

  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const uaPool = envUa
    ? [envUa]
    : (Array.isArray(userAgents) && userAgents.length > 0
        ? userAgents
        : (config.shinigami?.userAgents || [config.http.userAgent]));

  const branchCount = Math.max(1, parseInt(options.branches, 10) || 1);
  const startPage = Math.max(1, parseInt(options.startPage, 10) || 1);
  const endPage = Math.max(0, parseInt(options.endPage, 10) || 0);
  const dryRun = Boolean(options.dryRun);
  const retryFailedOnly = Boolean(options.retryFailed && !options.resume);

  // Reset progress if requested
  if (options.reset && !dryRun && fs.existsSync(progressFilePath)) {
    try {
      fs.unlinkSync(progressFilePath);
      logger.info('Progress reset successfully');
    } catch (e) {
      logger.warn(`Failed to reset progress: ${e.message}`);
    }
  }

  // Load previous progress on --resume or --retry-failed
  let loadedProgress = null;
  if ((options.resume || options.retryFailed) && !options.reset) {
    const raw = loadProgressFile(progressFilePath, logger);
    if (raw) {
      loadedProgress = normalizeLoadedProgress(raw, options.source);
      logger.info(
        `Loaded checkpoint: ${loadedProgress.completedPages.length} completed pages, ` +
        `${Object.keys(loadedProgress.partialPages).length} partial pages, ` +
        `${loadedProgress.failedPages.length} failed pages, ` +
        `${loadedProgress.failedComics.length} failed comics, ` +
        `${loadedProgress.failedChapters.length} failed chapters`
      );
    } else {
      logger.info('No previous progress found, starting fresh');
    }
  }

  const baseProgress = normalizeLoadedProgress(loadedProgress, options.source);

  const completedPagesSet = new Set(baseProgress.completedPages);
  const partialPages = {};
  for (const [k, v] of Object.entries(baseProgress.partialPages)) {
    const pageNum = parseInt(k, 10);
    if (pageNum > 0 && v && typeof v === 'object') {
      partialPages[String(pageNum)] = {
        totalComics: v.totalComics !== undefined ? v.totalComics : null,
        completedComics: Array.isArray(v.completedComics) ? [...new Set(v.completedComics)] : [],
        stoppedAt: v.stoppedAt || null
      };
    }
  }

  const failedPagesMap = new Map();
  for (const item of baseProgress.failedPages) {
    const pageNum = typeof item === 'number' ? item : parseInt(item?.page, 10);
    if (pageNum > 0) {
      failedPagesMap.set(pageNum, typeof item === 'number'
        ? { page: pageNum, reason: 'Previous failure', attempts: 1, lastTriedAt: null }
        : {
            page: pageNum,
            reason: item.reason || 'Previous failure',
            attempts: parseInt(item.attempts, 10) || 1,
            lastTriedAt: item.lastTriedAt || null
          });
    }
  }

  const failedComicsMap = new Map();
  for (const item of baseProgress.failedComics) {
    if (item && (item.comicKey || item.param || item.sourceId)) {
      const key = item.comicKey || getComicKey(options.source, item);
      failedComicsMap.set(key, {
        ...item,
        comicKey: key,
        attempts: parseInt(item.attempts, 10) || 1
      });
    }
  }

  const failedChaptersMap = new Map();
  for (const item of baseProgress.failedChapters) {
    if (item && (item.chapterId || item.chapterParam)) {
      const key = `${item.comicId || item.comicParam || 'c'}:${item.chapterParam || item.chapterId}`;
      failedChaptersMap.set(key, {
        ...item,
        attempts: parseInt(item.attempts, 10) || 1
      });
    }
  }

  // Priority work queues (each item attempted at most once per run)
  const pendingPartialPages = Object.keys(partialPages)
    .map(n => parseInt(n, 10))
    .filter(n => n > 0)
    .sort((a, b) => a - b);
  const pendingFailedPages = [...failedPagesMap.keys()]
    .filter(n => !partialPages[String(n)])
    .sort((a, b) => a - b);
  const pendingFailedComics = [...failedComicsMap.values()];
  const pendingFailedChapters = [...failedChaptersMap.values()];

  const inFlightPages = new Set();
  const emptyPagesSet = new Set();
  const activeComicLocks = new Set();
  const completedComicsInRun = new Set();

  let nextPage = options.resume && loadedProgress
    ? Math.max(startPage, baseProgress.nextPage || (baseProgress.lastPage ? baseProgress.lastPage + 1 : 1))
    : startPage;
  let eofReached = false;

  // Halt control
  let halted = false;
  let haltStatus = null; // 'paused_proxy_exhausted' | 'paused_stopped'
  let stopReason = null;
  let stoppedAt = null;

  const stats = {
    startTime: new Date(),
    endTime: null,
    pagesProcessed: 0,
    comics: { scraped: 0, inserted: 0, updated: 0, failed: 0 },
    chapters: { scraped: 0, inserted: 0, skipped: 0, failed: 0 },
    images: { scraped: 0, inserted: 0, skipped: 0, failed: 0 }
  };

  const branchStates = {};
  for (let b = 1; b <= branchCount; b++) {
    branchStates[String(b)] = {
      status: 'idle',
      currentPage: null,
      lastPage: null,
      proxy: null,
      comicsDone: 0,
      chaptersDone: 0,
      errors: 0
    };
  }

  const buildProgressSnapshot = (statusOverride = 'in_progress') => {
    const completedPages = [...completedPagesSet].sort((a, b) => a - b);
    const lastPage = completedPages.length > 0 ? completedPages[completedPages.length - 1] : 0;

    return {
      version: 2,
      source: options.source,
      strategy: 'queue',
      branchesCount: branchCount,
      proxyMode: proxyManager ? proxyManager.mode : (options.proxyMode || 'off'),
      branchesPerProxy: proxyManager ? proxyManager.branchesPerProxy : (options.branchesPerProxy || 2),
      startPage,
      endPage,
      nextPage,
      lastPage,
      completedPages,
      partialPages,
      failedPages: [...failedPagesMap.values()],
      failedComics: [...failedComicsMap.values()],
      failedChapters: [...failedChaptersMap.values()],
      branches: branchStates,
      proxySnapshot: proxyManager ? proxyManager.getSnapshot() : null,
      options: {
        skipChapters: Boolean(options.skipChapters),
        skipImages: Boolean(options.skipImages)
      },
      status: statusOverride,
      stopReason,
      stoppedAt,
      lastUpdated: new Date().toISOString()
    };
  };

  const persistProgress = (statusOverride = 'in_progress') => {
    if (dryRun || !progressFilePath) return;
    try {
      atomicWriteJson(progressFilePath, buildProgressSnapshot(statusOverride));
    } catch (e) {
      logger.warn(`Failed to save progress atomically: ${e.message}`);
    }
  };

  const triggerHalt = (status, reason) => {
    if (halted) return;
    halted = true;
    haltStatus = status;
    stopReason = reason;
    stoppedAt = new Date().toISOString();
    logger.warn(`Graceful halt triggered (${status}): ${reason}`);
    for (const key of Object.keys(branchStates)) {
      branchStates[key].status = 'halted';
    }
    persistProgress(status);
  };

  if (control && typeof control._bind === 'function') {
    control._bind((reason) => {
      triggerHalt('paused_stopped', `Stopped by signal: ${reason}`);
    });
  }

  const refreshBranchProxyLabel = (branchId) => {
    if (!proxyManager || proxyManager.mode === 'off') {
      branchStates[String(branchId)].proxy = 'direct';
      return;
    }
    const snap = proxyManager.getSnapshot();
    const assigned = snap.proxies.find(p => p.assignedBranches.includes(String(branchId)));
    if (assigned) {
      branchStates[String(branchId)].proxy = assigned.maskedUrl;
    }
  };

  const claimNextWork = () => {
    if (halted) return null;

    // Priority 1: partial pages left interrupted
    while (pendingPartialPages.length > 0) {
      const page = pendingPartialPages.shift();
      if (inFlightPages.has(page) || completedPagesSet.has(page)) continue;
      inFlightPages.add(page);
      return { kind: 'page', page, isPartial: true };
    }

    // Priority 2: previously failed pages
    while (pendingFailedPages.length > 0) {
      const page = pendingFailedPages.shift();
      if (inFlightPages.has(page) || completedPagesSet.has(page)) continue;
      inFlightPages.add(page);
      return { kind: 'page', page, isRetry: true };
    }

    // Priority 3: previously failed comics
    if (pendingFailedComics.length > 0) {
      return { kind: 'failed_comic', item: pendingFailedComics.shift() };
    }

    // Priority 4: previously failed chapters
    if (pendingFailedChapters.length > 0) {
      return { kind: 'failed_chapter', item: pendingFailedChapters.shift() };
    }

    // Priority 5: new pages from queue (skip when --retry-failed without --resume)
    if (retryFailedOnly || eofReached) {
      return null;
    }

    while (completedPagesSet.has(nextPage) || inFlightPages.has(nextPage)) {
      nextPage++;
    }

    if (endPage > 0 && nextPage > endPage) {
      return null;
    }

    const page = nextPage++;
    inFlightPages.add(page);
    return { kind: 'page', page, isPartial: false, isRetry: false };
  };

  const processComic = async (comicDetail) => {
    const {
      param, title, thumbnail, description, synopsis, genres,
      latestChapter, chapters, status, author, comicType, source, sourceId
    } = comicDetail;

    if (dryRun) {
      logger.info(`[DRY RUN] [${options.source}] Would save comic: ${title} (${(chapters || []).length} chapters)`);
      stats.comics.scraped++;
      return { comicId: null, param, success: true };
    }

    const result = await ComicService.upsert({
      param,
      title,
      thumbnail,
      description,
      synopsis,
      genres,
      latestChapter,
      status: status || 'Ongoing',
      author: author || null,
      comicType: comicType || 'Manga',
      source: source || options.source,
      sourceId: sourceId || null,
      url: comicDetail.url || null
    });

    if (result.action === 'inserted') stats.comics.inserted++;
    else if (result.action === 'updated') stats.comics.updated++;

    stats.comics.scraped++;
    return { comicId: result.id, param: result.param || param, success: Boolean(result.id) };
  };

  const processChapterImages = async (chapterId, chapterTarget, displayParam = chapterTarget, context = {}) => {
    if (options.skipImages || !chapterId) return;

    const hasImages = await ImageService.hasImages(chapterId);
    if (hasImages) {
      stats.images.skipped++;
      return;
    }

    const chapterData = await ChapterScraper.scrape(chapterTarget, {
      comicParam: context.comicParam || null,
      chapterParam: displayParam || null
    });
    const images = Array.isArray(chapterData?.images) ? chapterData.images : [];
    stats.images.scraped += images.length;

    if (images.length === 0) {
      logger.warn(`No images found for chapter ${displayParam}`);
      return;
    }

    if (!dryRun) {
      const result = await ImageService.bulkInsert(chapterId, images);
      stats.images.inserted += result.inserted || 0;
    }

    await delayChaptersFn();
  };

  const processChapters = async (comicId, chapters, comicParam, branchId) => {
    if (options.skipChapters || !comicId || dryRun) {
      return { synced: 0, missing: 0, halted: false };
    }

    const scrapedList = Array.isArray(chapters) ? chapters : [];
    const syncResult = await ChapterService.syncChapters(comicId, scrapedList, { source: options.source });

    stats.chapters.scraped += scrapedList.length;
    stats.chapters.inserted += syncResult.insertedCount || 0;
    stats.chapters.skipped += syncResult.existingCount || 0;
    branchStates[String(branchId)].chaptersDone += syncResult.insertedCount || 0;

    if (syncResult.missingCount > 0) {
      logger.info(`[${comicParam}] Synced ${syncResult.insertedCount}/${syncResult.missingCount} missing chapters`);
    }

    // Layer 3 anti-skip: ALWAYS check ALL chapters missing images (never gate on insertedCount > 0)
    if (!options.skipImages) {
      let imagelessChapters = [];
      if (typeof ChapterService.getChaptersWithoutImagesByComicId === 'function') {
        imagelessChapters = await ChapterService.getChaptersWithoutImagesByComicId(comicId, options.source);
      } else {
        imagelessChapters = Array.isArray(syncResult.insertedChapters) ? syncResult.insertedChapters : [];
      }

      // Enrich source_id lookup from freshly scraped chapters when DB row lacks it
      const scrapedByParam = new Map();
      for (const ch of scrapedList) {
        if (ch && ch.param) scrapedByParam.set(ch.param, ch);
      }

      for (const chapterRow of imagelessChapters) {
        if (halted) {
          return { ...syncResult, halted: true };
        }

        const scrapedMeta = scrapedByParam.get(chapterRow.param);
        const enrichedChapter = {
          ...chapterRow,
          sourceId: chapterRow.source_id || chapterRow.sourceId || scrapedMeta?.sourceId || scrapedMeta?.source_id || null
        };
        const target = getChapterTarget(enrichedChapter);
        const chapterKey = `${comicId}:${chapterRow.param || chapterRow.id}`;

        try {
          await processChapterImages(chapterRow.id, target, chapterRow.param, { comicParam });
          failedChaptersMap.delete(chapterKey);
        } catch (err) {
          if (isProxyExhaustedError(err)) {
            throw err;
          }
          logger.warn(`Failed to process images for ${chapterRow.param}: ${err.message}`);
          stats.images.failed++;
          branchStates[String(branchId)].errors += 1;

          const prev = failedChaptersMap.get(chapterKey);
          failedChaptersMap.set(chapterKey, {
            comicId,
            comicParam,
            chapterId: chapterRow.id,
            chapterParam: chapterRow.param,
            chapterTarget: target,
            reason: err.message,
            attempts: (prev?.attempts || 0) + 1,
            lastTriedAt: new Date().toISOString()
          });
        }
      }
    }

    return { ...syncResult, halted: false };
  };

  const handlePageWork = async (work, branchId) => {
    const { page } = work;
    const bState = branchStates[String(branchId)];
    bState.currentPage = page;
    bState.status = 'running';

    logger.info(`Claimed page ${page}${work.isPartial ? ' (resume partial)' : (work.isRetry ? ' (retry failed)' : '')}`);

    let pageComics = null;
    let pageMeta = null;

    try {
      if (typeof ComicListScraper.scrapePageWithMeta === 'function') {
        const res = await ComicListScraper.scrapePageWithMeta(page);
        pageComics = res.comics || [];
        pageMeta = res.meta || null;
      } else {
        pageComics = await ComicListScraper.scrapePage(page);
      }
      refreshBranchProxyLabel(branchId);
    } catch (pageErr) {
      if (isProxyExhaustedError(pageErr)) {
        if (!partialPages[String(page)]) {
          partialPages[String(page)] = {
            totalComics: null,
            completedComics: [],
            stoppedAt: new Date().toISOString()
          };
        } else {
          partialPages[String(page)].stoppedAt = new Date().toISOString();
        }
        inFlightPages.delete(page);
        triggerHalt('paused_proxy_exhausted', pageErr.message);
        return;
      }

      logger.error(`Failed to fetch comic list page ${page}: ${pageErr.message}`);
      bState.errors += 1;
      const prev = failedPagesMap.get(page);
      failedPagesMap.set(page, {
        page,
        reason: pageErr.message,
        attempts: (prev?.attempts || 0) + 1,
        lastTriedAt: new Date().toISOString()
      });
      inFlightPages.delete(page);
      persistProgress('in_progress');
      return;
    }

    // Layer 2: Anti-premature EOF check
    if (!pageComics || pageComics.length === 0) {
      emptyPagesSet.add(page);
      if (pageMeta && pageMeta.hasNext === false) {
        logger.info(`Page ${page} empty and provider reports hasNext=false, marking EOF`);
        eofReached = true;
      } else if (emptyPagesSet.has(page - 1) || emptyPagesSet.has(page + 1)) {
        logger.info(`Two consecutive empty pages detected around page ${page}, marking EOF`);
        eofReached = true;
      } else if (endPage > 0 && page >= endPage) {
        eofReached = true;
      } else {
        logger.warn(`Page ${page} returned 0 comics (awaiting confirmation before marking EOF)`);
      }
      inFlightPages.delete(page);
      return;
    }

    logger.info(`Found ${pageComics.length} comics on page ${page}`);

    const pageKey = String(page);
    if (!partialPages[pageKey]) {
      partialPages[pageKey] = {
        totalComics: pageComics.length,
        completedComics: [],
        stoppedAt: null
      };
    } else {
      partialPages[pageKey].totalComics = pageComics.length;
      partialPages[pageKey].stoppedAt = null;
    }

    const partialEntry = partialPages[pageKey];
    const doneOnPage = new Set(partialEntry.completedComics);

    try {
      for (let i = 0; i < pageComics.length; i++) {
        if (halted) {
          partialEntry.stoppedAt = new Date().toISOString();
          partialEntry.completedComics = [...doneOnPage];
          persistProgress(haltStatus || 'paused_stopped');
          break;
        }

        const comic = pageComics[i];
        const comicKey = getComicKey(options.source, comic);

        if (doneOnPage.has(comicKey)) {
          continue;
        }

        // Cross-branch deduplication against pagination drift
        if (completedComicsInRun.has(comicKey) || activeComicLocks.has(comicKey)) {
          doneOnPage.add(comicKey);
          partialEntry.completedComics = [...doneOnPage];
          continue;
        }

        activeComicLocks.add(comicKey);
        try {
          logger.progress(`Page ${page}`, i + 1, pageComics.length, comic.param);

          const detailTarget = getDetailTarget(comic);
          const detail = await ComicDetailScraper.scrape(detailTarget);
          refreshBranchProxyLabel(branchId);

          const { comicId, param: savedParam, success } = await processComic(detail);

          let chapterResult = { halted: false };
          if (success && comicId) {
            chapterResult = await processChapters(comicId, detail.chapters, savedParam || detail.param, branchId);
          }

          if (halted || chapterResult.halted) {
            partialEntry.stoppedAt = new Date().toISOString();
            partialEntry.completedComics = [...doneOnPage];
            persistProgress(haltStatus || 'paused_stopped');
            break;
          }

          doneOnPage.add(comicKey);
          completedComicsInRun.add(comicKey);
          failedComicsMap.delete(comicKey);
          partialEntry.completedComics = [...doneOnPage];
          bState.comicsDone += 1;

          persistProgress('in_progress');
          await delayComicsFn();
        } catch (comicErr) {
          if (isProxyExhaustedError(comicErr)) {
            // Do NOT mark this comic complete so resume re-attempts it immediately
            partialEntry.stoppedAt = new Date().toISOString();
            partialEntry.completedComics = [...doneOnPage];
            triggerHalt('paused_proxy_exhausted', comicErr.message);
            break;
          }

          logger.error(`Failed to process comic ${comic.param}: ${comicErr.message}`);
          stats.comics.failed++;
          bState.errors += 1;

          const prev = failedComicsMap.get(comicKey);
          failedComicsMap.set(comicKey, {
            page,
            comicKey,
            param: comic.param,
            sourceId: comic.sourceId || comic.source_id || null,
            reason: comicErr.message,
            attempts: (prev?.attempts || 0) + 1,
            lastTriedAt: new Date().toISOString()
          });

          // Mark comic attempted on this page so remaining comics finish; dead-letter tracks retry
          doneOnPage.add(comicKey);
          partialEntry.completedComics = [...doneOnPage];
          persistProgress('in_progress');
        } finally {
          activeComicLocks.delete(comicKey);
        }
      }

      if (!halted) {
        delete partialPages[pageKey];
        failedPagesMap.delete(page);
        completedPagesSet.add(page);
        stats.pagesProcessed += 1;
        bState.lastPage = page;
        bState.currentPage = null;

        if (pageMeta && pageMeta.hasNext === false) {
          logger.info(`Reached last page (${page}), marking EOF`);
          eofReached = true;
        }

        persistProgress('in_progress');
        logger.info(`Completed page ${page}`);
        await delayPagesFn();
      }
    } finally {
      inFlightPages.delete(page);
    }
  };

  const handleFailedComicWork = async (item, branchId) => {
    const comicKey = item.comicKey || getComicKey(options.source, item);
    if (activeComicLocks.has(comicKey)) return;
    activeComicLocks.add(comicKey);

    try {
      logger.info(`Retrying failed comic: ${item.param || comicKey}`);
      const detailTarget = getDetailTarget(item);
      const detail = await ComicDetailScraper.scrape(detailTarget);
      refreshBranchProxyLabel(branchId);

      const { comicId, param: savedParam, success } = await processComic(detail);
      if (success && comicId) {
        const chapterResult = await processChapters(comicId, detail.chapters, savedParam || detail.param, branchId);
        if (halted || chapterResult.halted) return;
      }

      failedComicsMap.delete(comicKey);
      completedComicsInRun.add(comicKey);
      branchStates[String(branchId)].comicsDone += 1;
      persistProgress('in_progress');
    } catch (err) {
      if (isProxyExhaustedError(err)) {
        triggerHalt('paused_proxy_exhausted', err.message);
        return;
      }
      logger.error(`Retry failed for comic ${item.param || comicKey}: ${err.message}`);
      branchStates[String(branchId)].errors += 1;
      const prev = failedComicsMap.get(comicKey);
      failedComicsMap.set(comicKey, {
        ...item,
        comicKey,
        reason: err.message,
        attempts: (prev?.attempts || 0) + 1,
        lastTriedAt: new Date().toISOString()
      });
      persistProgress('in_progress');
    } finally {
      activeComicLocks.delete(comicKey);
    }
  };

  const handleFailedChapterWork = async (item, branchId) => {
    const chapterKey = `${item.comicId || item.comicParam || 'c'}:${item.chapterParam || item.chapterId}`;
    try {
      logger.info(`Retrying failed chapter: ${item.chapterParam || item.chapterId}`);
      await processChapterImages(item.chapterId, item.chapterTarget || item.chapterParam, item.chapterParam, {
        comicParam: item.comicParam || null
      });
      refreshBranchProxyLabel(branchId);
      failedChaptersMap.delete(chapterKey);
      branchStates[String(branchId)].chaptersDone += 1;
      persistProgress('in_progress');
    } catch (err) {
      if (isProxyExhaustedError(err)) {
        triggerHalt('paused_proxy_exhausted', err.message);
        return;
      }
      logger.warn(`Retry failed for chapter ${item.chapterParam || item.chapterId}: ${err.message}`);
      branchStates[String(branchId)].errors += 1;
      const prev = failedChaptersMap.get(chapterKey);
      failedChaptersMap.set(chapterKey, {
        ...item,
        reason: err.message,
        attempts: (prev?.attempts || 0) + 1,
        lastTriedAt: new Date().toISOString()
      });
      persistProgress('in_progress');
    }
  };

  const runBranchWorker = async (branchId) => {
    const userAgent = uaPool[(branchId - 1) % uaPool.length];
    return runWithBranchContext(
      { branchId, proxyManager, userAgent },
      async () => {
        refreshBranchProxyLabel(branchId);
        logger.info(`Branch started (proxy=${branchStates[String(branchId)].proxy || 'direct'})`);

        while (!halted) {
          const work = claimNextWork();
          if (!work) {
            break;
          }

          if (work.kind === 'page') {
            await handlePageWork(work, branchId);
          } else if (work.kind === 'failed_comic') {
            await handleFailedComicWork(work.item, branchId);
          } else if (work.kind === 'failed_chapter') {
            await handleFailedChapterWork(work.item, branchId);
          }
        }

        if (!halted) {
          branchStates[String(branchId)].status = 'completed';
          branchStates[String(branchId)].currentPage = null;
        }
        logger.info(`Branch finished (status=${branchStates[String(branchId)].status}, comics=${branchStates[String(branchId)].comicsDone})`);
      }
    );
  };

  // Launch branch workers concurrently inside this single process
  const workerPromises = [];
  for (let b = 1; b <= branchCount; b++) {
    workerPromises.push(runBranchWorker(b));
  }
  await Promise.all(workerPromises);

  stats.endTime = new Date();

  let finalStatus = 'completed';
  let exitCode = EXIT_CODE_SUCCESS;

  const hasWarnings = (
    failedPagesMap.size > 0 ||
    failedComicsMap.size > 0 ||
    failedChaptersMap.size > 0 ||
    Object.keys(partialPages).length > 0
  );

  if (haltStatus === 'paused_proxy_exhausted') {
    finalStatus = 'paused_proxy_exhausted';
    exitCode = EXIT_CODE_PROXY_HALT;
  } else if (haltStatus === 'paused_stopped') {
    finalStatus = 'paused_stopped';
    exitCode = EXIT_CODE_SUCCESS;
  } else if (hasWarnings) {
    finalStatus = 'completed_with_warnings';
    exitCode = EXIT_CODE_SUCCESS;
  }

  const finalProgress = buildProgressSnapshot(finalStatus);
  persistProgress(finalStatus);

  return {
    status: finalStatus,
    exitCode,
    stats,
    progress: finalProgress
  };
};

module.exports = {
  EXIT_CODE_SUCCESS,
  EXIT_CODE_ERROR,
  EXIT_CODE_PROXY_HALT,
  DEFAULT_MAX_BRANCHES,
  DEFAULT_BRANCHES,
  resolveMaxBranches,
  resolveDefaultBranches,
  validateBranchCount,
  getComicKey,
  atomicWriteJson,
  loadProgressFile,
  normalizeLoadedProgress,
  createCoordinatorControl,
  runFullScrapeCoordinator
};
