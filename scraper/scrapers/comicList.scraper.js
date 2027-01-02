/**
 * ===========================================
 * AF-Komik Scraper - Komiku Comic List Scraper (v2)
 * ===========================================
 *
 * Fetches comic lists, latest updates, popular comics, and search results
 * from the new Komiku JSON API ({KOMIKU_BASE_URL}/api/comics?view=list&page={n}).
 */

const config = require('../config/scraper.config');
const logger = require('../config/logger');
const { fetchJson } = require('../utils/http');
const { withRetry } = require('../utils/retry');
const { delayBetweenPages } = require('../utils/delay');

const SOURCE = 'komiku';

const getBaseUrl = () => {
  return String(
    process.env.KOMIKU_BASE_URL ||
    config.komiku?.baseUrl ||
    config.baseUrl ||
    'https://komiku.to'
  ).replace(/\/+$/, '');
};

const getApiBaseUrl = () => `${getBaseUrl()}/api`;

const truncate = (str, maxLen) => {
  if (str === null || str === undefined) return null;
  const s = String(str).trim();
  if (!s) return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
};

const isProxyExhaustedError = (error) => {
  return Boolean(error && (error.isProxyExhausted || error.code === 'PROXY_EXHAUSTED'));
};

/**
 * Pick the highest-resolution variant URL from a Komiku thumbnail object.
 *
 * @param {string|Object|null|undefined} thumbnail
 * @param {string|null} [fallback=null]
 * @returns {string|null}
 */
const pickThumbnailUrl = (thumbnail, fallback = null) => {
  if (!thumbnail) return fallback;
  if (typeof thumbnail === 'string') {
    const trimmed = thumbnail.trim();
    return trimmed || fallback;
  }

  if (thumbnail && typeof thumbnail === 'object') {
    if (thumbnail.variants && typeof thumbnail.variants === 'object') {
      const entries = Object.entries(thumbnail.variants).filter(
        ([, val]) => typeof val === 'string' && val.trim().length > 0
      );
      if (entries.length > 0) {
        entries.sort((a, b) => {
          const wa = parseInt((a[0].match(/(\d+)/) || [])[1] || '0', 10);
          const wb = parseInt((b[0].match(/(\d+)/) || [])[1] || '0', 10);
          return wb - wa;
        });
        return entries[0][1].trim();
      }
    }
    if (typeof thumbnail.url === 'string' && thumbnail.url.trim()) {
      return thumbnail.url.trim();
    }
  }

  return fallback;
};

/**
 * Strictly map raw type label to MySQL ENUM('Manga', 'Manhwa', 'Manhua', 'Webtoon', 'Other').
 *
 * @param {string} raw
 * @returns {string}
 */
const mapComicType = (raw) => {
  const text = String(raw || '').trim();
  if (/manhwa/i.test(text)) return 'Manhwa';
  if (/manhua/i.test(text)) return 'Manhua';
  if (/webtoon|web\s*comic/i.test(text)) return 'Webtoon';
  if (/manga/i.test(text)) return 'Manga';
  if (/lainnya|other/i.test(text)) return 'Other';
  return 'Manga';
};

/**
 * Strictly map raw status label to MySQL ENUM('Ongoing', 'Completed', 'Hiatus', 'Dropped').
 *
 * @param {string} raw
 * @returns {string}
 */
const mapStatus = (raw) => {
  const text = String(raw || '').trim();
  if (/completed|tamat|end|finished/i.test(text)) return 'Completed';
  if (/hiatus/i.test(text)) return 'Hiatus';
  if (/dropped|cancel/i.test(text)) return 'Dropped';
  return 'Ongoing';
};

/**
 * Komiku Comic List Scraper
 */
const ComicListScraper = {

  /**
   * Extract comic slug/param from URL or raw slug string.
   * Example: https://komiku.to/manga/the-graymark -> the-graymark
   *
   * @param {string} url
   * @returns {string|null}
   */
  extractParam(url) {
    if (!url) return null;
    const cleaned = String(url).trim().split(/[?#]/)[0].replace(/\/+$/, '');
    if (!cleaned) return null;

    const mangaMatch = cleaned.match(/\/manga\/([^/]+)$/i);
    if (mangaMatch) return mangaMatch[1];

    if (!cleaned.includes('/') && !cleaned.includes(':')) {
      return cleaned;
    }

    const parts = cleaned.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : null;
  },

  /**
   * Normalize a single comic item from /api/comics.
   *
   * @param {Object} item
   * @returns {Object|null}
   */
  normalizeListItem(item) {
    if (!item || !item.slug) {
      return null;
    }

    const slug = truncate(String(item.slug).trim(), 255);
    if (!slug) return null;

    const baseUrl = getBaseUrl();
    const title = truncate(item.title || slug, 500) || slug;
    const description = truncate(item.blurb || item.summary || '', 2000) || null;
    const genres = Array.isArray(item.genres)
      ? [...new Set(item.genres.map(g => (typeof g === 'string' ? g : g?.name || '').trim()).filter(Boolean))]
      : [];
    const latestNumber = item.latest_chapter?.number;
    const latestChapter = (latestNumber !== undefined && latestNumber !== null && latestNumber !== '')
      ? truncate(`Chapter ${latestNumber}`, 50)
      : null;

    return {
      source: SOURCE,
      sourceId: slug,
      param: slug,
      title,
      thumbnail: pickThumbnailUrl(item.thumbnail, null),
      description,
      genres,
      comicType: mapComicType(item.type?.name || item.type?.slug || ''),
      status: mapStatus(item.status?.name || item.status?.slug || ''),
      latestChapter,
      isPremium: Boolean(item.is_premium),
      url: `${baseUrl}/manga/${slug}`
    };
  },

  /**
   * Fetch a page of comics along with pagination metadata.
   *
   * @param {number} [pageNum=1]
   * @param {Object} [opts={}]
   * @param {string} [opts.sort]
   * @param {string} [opts.query]
   * @returns {Promise<{ comics: Array, meta: Object }>}
   */
  async scrapePageWithMeta(pageNum = 1, opts = {}) {
    const page = Math.max(1, parseInt(pageNum, 10) || 1);
    const baseUrl = getBaseUrl();
    const params = new URLSearchParams({
      view: 'list',
      page: String(page)
    });

    if (opts.sort) {
      params.set('sort', String(opts.sort).trim());
    }
    if (opts.query) {
      params.set('q', String(opts.query).trim());
    }

    const url = `${getApiBaseUrl()}/comics?${params.toString()}`;
    logger.info(`[Komiku] Fetching comic list page ${page}: ${url}`);

    try {
      const payload = await withRetry(
        () => fetchJson(url, {
          Referer: baseUrl,
          Origin: baseUrl
        }),
        { operation: `komiku-list-page-${page}`, throwOnFail: true }
      );

      const rawItems = Array.isArray(payload?.items) ? payload.items : [];
      const comics = rawItems
        .map(item => this.normalizeListItem(item))
        .filter(Boolean);

      const currentPage = Number(payload?.page) > 0 ? Number(payload.page) : page;
      const perPage = Number(payload?.per_page) > 0 ? Number(payload.per_page) : (config.komiku?.pageSize || 24);
      const totalRecords = Number(payload?.total) > 0 ? Number(payload.total) : 0;
      const totalPages = totalRecords > 0
        ? Math.ceil(totalRecords / perPage)
        : (comics.length >= perPage ? currentPage + 1 : currentPage);
      const hasNext = totalRecords > 0
        ? (currentPage < totalPages && comics.length > 0)
        : (comics.length >= perPage);

      const meta = {
        page: currentPage,
        perPage,
        totalPages,
        totalRecords,
        hasNext,
        hasPrev: currentPage > 1
      };

      logger.info(`[Komiku] Found ${comics.length} comics on page ${page} (total=${totalRecords}, totalPages=${totalPages}, hasNext=${hasNext})`);
      return { comics, meta };
    } catch (error) {
      logger.error(`[Komiku] Failed to scrape comic list page ${page}: ${error.message}`);
      throw error;
    }
  },

  /**
   * Scrape a single comic list page (returns comics array).
   *
   * @param {number} [pageNum=1]
   * @param {Object} [opts={}]
   * @returns {Promise<Array>}
   */
  async scrapePage(pageNum = 1, opts = {}) {
    const { comics } = await this.scrapePageWithMeta(pageNum, opts);
    return comics;
  },

  /**
   * Scrape a single latest updates page.
   *
   * @param {number} [pageNum=1]
   * @returns {Promise<Array>}
   */
  async scrapeLatestPage(pageNum = 1) {
    return this.scrapePage(pageNum);
  },

  /**
   * Check whether a next page exists after pageNum.
   *
   * @param {number} pageNum
   * @returns {Promise<boolean>}
   */
  async hasNextPage(pageNum) {
    try {
      const { meta } = await this.scrapePageWithMeta(pageNum);
      return Boolean(meta.hasNext);
    } catch (error) {
      return false;
    }
  },

  /**
   * Scrape multiple pages of comic list sequentially.
   *
   * @param {Object} [options={}]
   * @param {number} [options.startPage=1]
   * @param {number} [options.endPage=0]
   * @param {Function} [options.onPageComplete=null]
   * @returns {Promise<Array>}
   */
  async scrapeMultiplePages({ startPage = 1, endPage = 0, onPageComplete = null } = {}) {
    const allComics = [];
    let currentPage = startPage;
    let hasMore = true;

    logger.separator('Komiku Comic List Scraping');

    while (hasMore) {
      if (endPage > 0 && currentPage > endPage) {
        logger.info(`Reached page limit (${endPage}), stopping`);
        break;
      }

      try {
        const { comics, meta } = await this.scrapePageWithMeta(currentPage);

        if (comics.length === 0) {
          logger.info(`No comics found on page ${currentPage}, stopping`);
          break;
        }

        allComics.push(...comics);

        if (onPageComplete) {
          await onPageComplete(currentPage, comics, allComics.length);
        }

        logger.progress('Comic List', currentPage, endPage || meta.totalPages || '∞', `${allComics.length} comics total`);

        hasMore = Boolean(meta.hasNext);
        if (hasMore) {
          await delayBetweenPages();
        }

        currentPage++;
      } catch (error) {
        if (isProxyExhaustedError(error)) {
          throw error;
        }
        logger.error(`Error on page ${currentPage}: ${error.message}`);
        currentPage++;
        await delayBetweenPages();
      }
    }

    logger.info(`Comic list scraping complete: ${allComics.length} comics from ${currentPage - startPage} pages`);
    return allComics;
  },

  /**
   * Scrape latest comics (for periodic updates) with deduplication by param.
   *
   * @param {number} [pageLimit=10]
   * @returns {Promise<Array>}
   */
  async scrapeLatest(pageLimit = 10) {
    const allComics = [];
    const seenParams = new Set();

    logger.separator('Komiku Latest Comics Scraping');

    for (let page = 1; page <= pageLimit; page++) {
      try {
        const { comics, meta } = await this.scrapePageWithMeta(page);

        if (comics.length === 0) {
          logger.info(`[Komiku] No more comics on latest page ${page}`);
          break;
        }

        for (const comic of comics) {
          if (!seenParams.has(comic.param)) {
            seenParams.add(comic.param);
            allComics.push(comic);
          }
        }

        logger.progress('Komiku Latest', page, pageLimit, `${allComics.length} unique comics`);

        if (!meta.hasNext) {
          logger.info(`[Komiku] Reached last page (${meta.totalPages}), stopping`);
          break;
        }

        if (page < pageLimit) {
          await delayBetweenPages();
        }
      } catch (error) {
        logger.warn(`[Komiku] Error on latest page ${page}: ${error.message}`);
        if (error.isCloudflare || isProxyExhaustedError(error)) {
          throw error;
        }
      }
    }

    logger.info(`[Komiku] Latest scraping complete: ${allComics.length} unique comics`);
    return allComics;
  },

  /**
   * Fetch popular comics.
   *
   * @param {number} [pageNum=1]
   * @returns {Promise<Array>}
   */
  async scrapePopular(pageNum = 1) {
    return this.scrapePage(pageNum, { sort: 'popular' });
  },

  /**
   * Search comics on Komiku by keyword.
   *
   * @param {string} keyword
   * @param {number} [pageNum=1]
   * @returns {Promise<Array>}
   */
  async search(keyword, pageNum = 1) {
    return this.scrapePage(pageNum, { query: keyword });
  }
};

module.exports = ComicListScraper;
