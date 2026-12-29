/**
 * ===========================================
 * AF-Komik Scraper - Shinigami Chapter Scraper
 * ===========================================
 *
 * Fetches chapter image URLs from the Shinigami internal JSON API.
 * Endpoint: GET /chapter/detail/{chapterId}
 */

const config = require('../../config/scraper.config');
const logger = require('../../config/logger');
const {
  fetchShinigamiJson,
  extractShinigamiId,
  joinImageUrl,
  normalizeText
} = require('./shinigami.http');

/**
 * Shinigami Chapter Scraper
 */
const ShinigamiChapterScraper = {

  /**
   * Check whether a string looks like a valid HTTP(S) image URL.
   * @param {string} url
   * @returns {boolean}
   */
  isValidImageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return /^https?:\/\/.+/i.test(url.trim());
  },

  /**
   * Scrape chapter detail and construct deduplicated CDN image URLs.
   *
   * @param {string|object} chapterIdentifier - chapter_id UUID, /chapter/<uuid> URL, or { sourceId, param }
   * @returns {Promise<object>}
   */
  async scrape(chapterIdentifier) {
    const chapterId = extractShinigamiId(chapterIdentifier);
    if (!chapterId) {
      throw new Error('Shinigami chapter ID (chapter_id) is required');
    }

    logger.debug(`[Shinigami] Scraping chapter: ${chapterId}`);

    const payload = await fetchShinigamiJson(`/chapter/detail/${encodeURIComponent(chapterId)}`, {
      operation: `shinigami-chapter-${chapterId}`
    });

    const item = payload.data;
    if (!item || typeof item !== 'object') {
      throw new Error(`Empty chapter detail returned for Shinigami ID: ${chapterId}`);
    }

    const baseUrl = item.base_url || config.shinigami.defaultImageBaseUrl;
    const chapterPath = item.chapter?.path || '';
    const rawPages = Array.isArray(item.chapter?.data) ? item.chapter.data : [];

    const images = [];
    const seenUrls = new Set();

    for (const filename of rawPages) {
      const fullUrl = joinImageUrl(baseUrl, chapterPath, filename);
      if (this.isValidImageUrl(fullUrl) && !seenUrls.has(fullUrl)) {
        seenUrls.add(fullUrl);
        images.push(fullUrl);
      }
    }

    const sourceId = String(item.chapter_id || chapterId).trim();
    const title = normalizeText(item.chapter_title) || (
      item.chapter_number !== undefined && item.chapter_number !== null && item.chapter_number !== ''
        ? `Chapter ${item.chapter_number}`
        : `Chapter ${sourceId}`
    );

    const result = {
      param: sourceId,
      sourceId,
      comicId: item.manga_id ? String(item.manga_id).trim() : null,
      title,
      images,
      imageCount: images.length,
      prevChapter: item.prev_chapter_id ? String(item.prev_chapter_id).trim() : null,
      nextChapter: item.next_chapter_id ? String(item.next_chapter_id).trim() : null,
      url: `${config.shinigami.baseUrl.replace(/\/+$/, '')}/chapter/${sourceId}`
    };

    logger.debug(`[Shinigami] Chapter scraped: ${sourceId} (${images.length} images)`);
    return result;
  },

  /**
   * Convenience helper returning only image URLs.
   *
   * @param {string|object} chapterIdentifier
   * @returns {Promise<string[]>}
   */
  async scrapeImages(chapterIdentifier) {
    const result = await this.scrape(chapterIdentifier);
    return result.images;
  }
};

module.exports = ShinigamiChapterScraper;
