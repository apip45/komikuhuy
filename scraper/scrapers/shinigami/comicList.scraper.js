/**
 * ===========================================
 * AF-Komik Scraper - Shinigami Comic List Scraper
 * ===========================================
 *
 * Fetches comic lists, latest updates, popular comics, and search results
 * from the Shinigami internal JSON API (https://api.shinigami.io/v1/manga/list).
 */

const config = require('../../config/scraper.config');
const logger = require('../../config/logger');
const { delayBetweenPages } = require('../../utils/delay');
const {
  fetchShinigamiJson,
  normalizeText,
  cleanTitle,
  truncate,
  slugify,
  mapStatus,
  mapComicType
} = require('./shinigami.http');

const SOURCE = 'shinigami';

/**
 * Shinigami Comic List Scraper
 */
const ShinigamiComicListScraper = {

  /**
   * Normalize a single manga item returned by /manga/list
   * @param {object} item
   * @returns {object|null}
   */
  normalizeListItem(item) {
    if (!item || !item.manga_id) {
      return null;
    }

    const sourceId = String(item.manga_id).trim();
    const title = truncate(cleanTitle(item.title || ''), 500) || sourceId;
    const param = slugify(title, sourceId.slice(0, 8));
    const description = normalizeText(item.description || '') || null;
    const genres = Array.isArray(item.taxonomy?.Genre)
      ? item.taxonomy.Genre.map((g) => normalizeText(g?.name)).filter(Boolean)
      : [];
    const formatName = item.taxonomy?.Format?.[0]?.name || '';
    const author = truncate(normalizeText(item.taxonomy?.Author?.[0]?.name || ''), 255) || null;
    const latestChapter = item.latest_chapter_number !== undefined && item.latest_chapter_number !== null && item.latest_chapter_number !== ''
      ? truncate(`Chapter ${item.latest_chapter_number}`, 50)
      : null;

    return {
      source: SOURCE,
      sourceId,
      param,
      title,
      thumbnail: item.cover_image_url || item.cover_portrait_url || null,
      description,
      genres,
      comicType: mapComicType(formatName),
      status: mapStatus(item.status),
      author,
      latestChapter,
      url: `${config.shinigami.baseUrl.replace(/\/+$/, '')}/series/${sourceId}`
    };
  },

  /**
   * Fetch a page of comics along with pagination metadata.
   *
   * @param {number} [pageNum=1]
   * @param {object} [opts]
   * @param {number} [opts.pageSize]
   * @param {string} [opts.sort='latest']
   * @param {string} [opts.sortOrder='desc']
   * @param {string} [opts.query]
   * @returns {Promise<{ comics: Array, meta: object }>}
   */
  async scrapePageWithMeta(pageNum = 1, opts = {}) {
    const page = Math.max(1, parseInt(pageNum, 10) || 1);
    const pageSize = parseInt(opts.pageSize, 10) || config.shinigami.pageSize || 30;
    const offset = (page - 1) * pageSize;

    const params = new URLSearchParams({
      offset: String(offset),
      limit: String(pageSize)
    });

    // Only set sort explicitly when requested, or default to 'latest' when not searching
    const sort = opts.sort || (opts.query ? null : 'latest');
    if (sort) {
      params.set('sort', String(sort));
    }

    if (opts.sortOrder) {
      params.set('sort_order', String(opts.sortOrder));
    }

    if (opts.query) {
      params.set('q', String(opts.query).trim());
    }

    const endpoint = `/manga/list?${params.toString()}`;
    logger.info(`[Shinigami] Fetching comic list page ${page}: ${endpoint}`);

    const payload = await fetchShinigamiJson(endpoint, {
      operation: `shinigami-list-page-${page}`
    });

    const rawList = Array.isArray(payload.data) ? payload.data : [];
    const comics = rawList
      .map((item) => this.normalizeListItem(item))
      .filter(Boolean);

    const rawMeta = payload.meta || {};
    const hasExplicitMetaPage = Number(rawMeta.page) > 0;
    const currentPage = hasExplicitMetaPage ? Number(rawMeta.page) : page;
    const hasMetaTotalPage = hasExplicitMetaPage && Number(rawMeta.total_page) > 0;
    const totalPages = hasMetaTotalPage
      ? Number(rawMeta.total_page)
      : (rawMeta.has_next === false ? currentPage : (comics.length >= pageSize ? currentPage + 1 : currentPage));
    const totalRecords = Number(rawMeta.total_record) || comics.length;
    const hasNext = typeof rawMeta.has_next === 'boolean'
      ? (rawMeta.has_next && comics.length > 0)
      : (hasMetaTotalPage ? currentPage < totalPages && comics.length > 0 : comics.length >= pageSize);

    const meta = {
      page: currentPage,
      offset,
      pageSize: Number(rawMeta.limit) || Number(rawMeta.page_size) || pageSize,
      totalPages,
      totalRecords,
      nextCursor: rawMeta.next_cursor || null,
      hasNext,
      hasPrev: currentPage > 1
    };

    logger.info(`[Shinigami] Found ${comics.length} comics on page ${page} (offset=${offset}, limit=${meta.pageSize}, hasNext=${hasNext})`);
    return { comics, meta };
  },

  /**
   * Scrape a single comic list page (returns comics array).
   *
   * @param {number} [pageNum=1]
   * @param {object} [opts]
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
    return this.scrapePage(pageNum, { sort: 'latest' });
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
   * Scrape multiple pages of latest comics with deduplication by sourceId.
   *
   * @param {number} [pageLimit=10]
   * @returns {Promise<Array>}
   */
  async scrapeLatest(pageLimit = 10) {
    const allComics = [];
    const seenIds = new Set();

    logger.separator('Shinigami Latest Comics');

    for (let page = 1; page <= pageLimit; page++) {
      try {
        const { comics, meta } = await this.scrapePageWithMeta(page, {
          sort: 'latest'
        });

        if (comics.length === 0) {
          logger.info(`[Shinigami] No comics returned on page ${page}, stopping`);
          break;
        }

        for (const comic of comics) {
          if (!seenIds.has(comic.sourceId)) {
            seenIds.add(comic.sourceId);
            allComics.push(comic);
          }
        }

        logger.progress('Shinigami Latest', page, pageLimit, `${allComics.length} unique comics`);

        if (!meta.hasNext) {
          logger.info(`[Shinigami] Reached last page (${meta.totalPages}), stopping`);
          break;
        }

        if (page < pageLimit) {
          await delayBetweenPages();
        }
      } catch (error) {
        logger.warn(`[Shinigami] Error on latest page ${page}: ${error.message}`);
        if (error.isCloudflare) {
          throw error;
        }
      }
    }

    logger.info(`[Shinigami] Latest scraping complete: ${allComics.length} unique comics`);
    return allComics;
  },

  /**
   * Fetch popular comics sorted by rank.
   *
   * @param {number} [pageSize=50]
   * @returns {Promise<Array>}
   */
  async scrapePopular(pageSize = 30) {
    const { comics } = await this.scrapePageWithMeta(1, {
      pageSize,
      sort: 'popularity'
    });
    return comics;
  },

  /**
   * Search comics on Shinigami by keyword.
   *
   * @param {string} keyword
   * @param {number} [pageSize=50]
   * @returns {Promise<Array>}
   */
  async search(keyword, pageSize = 30) {
    const cleanKeyword = normalizeText(keyword);
    if (!cleanKeyword) {
      return [];
    }

    const { comics } = await this.scrapePageWithMeta(1, {
      pageSize,
      query: cleanKeyword
    });
    return comics;
  }
};

module.exports = ShinigamiComicListScraper;
