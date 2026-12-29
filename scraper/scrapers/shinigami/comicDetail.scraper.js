/**
 * ===========================================
 * AF-Komik Scraper - Shinigami Comic Detail Scraper
 * ===========================================
 *
 * Fetches full comic metadata and paginated chapter list
 * from the Shinigami internal JSON API.
 *
 * Endpoints:
 * - GET /manga/detail/{mangaId}
 * - GET /chapter/{mangaId}/list?limit=100[&cursor={next_cursor}]
 *   (falls back to legacy page/page_size pagination if meta.total_page is returned)
 */

const config = require('../../config/scraper.config');
const logger = require('../../config/logger');
const { delayBetweenChapters } = require('../../utils/delay');
const {
  fetchShinigamiJson,
  normalizeText,
  cleanTitle,
  truncate,
  slugify,
  extractShinigamiId,
  mapStatus,
  mapComicType
} = require('./shinigami.http');

const SOURCE = 'shinigami';

/**
 * Parse a release date value safely.
 * @param {string|number|Date|null|undefined} value
 * @returns {Date|null}
 */
const parseDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return isNaN(date.getTime()) ? null : date;
};

/**
 * Shinigami Comic Detail Scraper
 */
const ShinigamiComicDetailScraper = {

  /**
   * Normalize raw chapter list items from /chapter/{mangaId}/list.
   * Disambiguates duplicate chapter slugs inside the same comic using short chapter_id.
   *
   * @param {Array} rawChapters
   * @returns {Array}
   */
  normalizeChapters(rawChapters = []) {
    if (!Array.isArray(rawChapters) || rawChapters.length === 0) {
      return [];
    }

    const baseWebUrl = config.shinigami.baseUrl.replace(/\/+$/, '');
    const seenIds = new Set();
    const seenParams = new Set();
    const chapters = [];

    for (const ch of rawChapters) {
      if (!ch || !ch.chapter_id) continue;

      const sourceId = String(ch.chapter_id).trim();
      if (seenIds.has(sourceId)) continue;
      seenIds.add(sourceId);

      const shortId = sourceId.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase() || 'ch';
      const rawNumber = ch.chapter_number;
      const rawTitle = normalizeText(ch.chapter_title || '');

      let number = 0;
      if (rawNumber !== undefined && rawNumber !== null && rawNumber !== '' && !isNaN(Number(rawNumber))) {
        number = parseFloat(rawNumber);
      } else {
        const match = rawTitle.match(/(\d+(?:\.\d+)?)/);
        number = match ? parseFloat(match[1]) : 0;
      }

      // Format readable label
      let label;
      const hasNumber = rawNumber !== undefined && rawNumber !== null && String(rawNumber).trim() !== '';
      if (rawTitle && /^(chapter|ch\.?|episode|ep\.?|prologue|prolog)\b/i.test(rawTitle)) {
        label = rawTitle;
      } else if (hasNumber && rawTitle) {
        label = `Chapter ${rawNumber} - ${rawTitle}`;
      } else if (hasNumber) {
        label = `Chapter ${rawNumber}`;
      } else if (rawTitle) {
        label = rawTitle;
      } else {
        label = `Chapter ${shortId}`;
      }
      label = truncate(label, 100);

      // Build stable unique param per comic
      let baseParam;
      if (hasNumber) {
        const numSlug = String(rawNumber).trim().replace(/\./g, '-').replace(/[^a-z0-9-]/gi, '');
        baseParam = numSlug ? `chapter-${numSlug}` : `chapter-${shortId}`;
      } else {
        baseParam = `chapter-${slugify(rawTitle, shortId)}`;
      }

      let param = baseParam;
      if (seenParams.has(param)) {
        param = `${baseParam}-${shortId}`;
      }
      param = truncate(param, 255);
      seenParams.add(param);

      chapters.push({
        sourceId,
        param,
        label,
        number,
        releaseDate: parseDate(ch.release_date || ch.created_at),
        url: `${baseWebUrl}/chapter/${sourceId}`
      });
    }

    // Sort descending by chapter number (newest first)
    chapters.sort((a, b) => b.number - a.number);
    return chapters;
  },

  /**
   * Fetch all chapters across all pages for a comic.
   *
   * @param {string} mangaId
   * @returns {Promise<Array>} Normalized chapter array sorted descending
   */
  async fetchAllChapters(mangaId) {
    const pageSize = config.shinigami.chapterPageSize || 100;
    const maxPages = config.shinigami.maxChapterPages || 50;
    const allRawChapters = [];
    const seenIds = new Set();

    let iteration = 1;
    let cursor = null;
    let mode = 'cursor'; // switches to 'page' if server returns legacy meta.total_page
    let totalPages = null;

    while (iteration <= maxPages) {
      let endpoint;
      if (mode === 'page') {
        endpoint = `/chapter/${encodeURIComponent(mangaId)}/list?page=${iteration}&page_size=${pageSize}&sort_by=chapter_number&sort_order=desc`;
      } else {
        const params = new URLSearchParams({ limit: String(pageSize) });
        if (cursor) {
          params.set('cursor', cursor);
        }
        endpoint = `/chapter/${encodeURIComponent(mangaId)}/list?${params.toString()}`;
      }

      const payload = await fetchShinigamiJson(endpoint, {
        operation: `shinigami-chapters-${mangaId}-p${iteration}`
      });

      const pageItems = Array.isArray(payload.data) ? payload.data : [];
      if (pageItems.length === 0) {
        break;
      }

      for (const item of pageItems) {
        const id = item?.chapter_id ? String(item.chapter_id).trim() : null;
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          allRawChapters.push(item);
        }
      }

      const meta = payload.meta || {};
      const hasCursorMeta = typeof meta.has_next === 'boolean' || meta.next_cursor !== undefined;
      const metaTotal = Number(meta.total_page);

      if (hasCursorMeta) {
        const nextCursor = meta.next_cursor ? String(meta.next_cursor).trim() : '';
        if (!meta.has_next || !nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      } else if (!isNaN(metaTotal) && metaTotal > 0) {
        mode = 'page';
        totalPages = metaTotal;
        if (iteration >= totalPages) {
          break;
        }
      } else if (pageItems.length < pageSize) {
        break;
      } else {
        break;
      }

      iteration++;
      if (iteration <= maxPages) {
        await delayBetweenChapters();
      }
    }

    if (iteration > maxPages) {
      logger.warn(`[Shinigami] Reached maxChapterPages (${maxPages}) for ${mangaId}${totalPages ? `; totalPages=${totalPages}` : ''}`);
    }

    return this.normalizeChapters(allRawChapters);
  },

  /**
   * Scrape full comic detail + chapters from Shinigami API.
   *
   * @param {string|object} identifier - manga_id UUID, /series/<uuid> URL, or { sourceId, param }
   * @returns {Promise<object>}
   */
  async scrape(identifier) {
    const mangaId = extractShinigamiId(identifier);
    if (!mangaId) {
      throw new Error('Shinigami comic ID (manga_id) is required');
    }

    logger.debug(`[Shinigami] Scraping comic detail: ${mangaId}`);

    const detailPayload = await fetchShinigamiJson(`/manga/detail/${encodeURIComponent(mangaId)}`, {
      operation: `shinigami-detail-${mangaId}`
    });

    const item = detailPayload.data;
    if (!item || typeof item !== 'object') {
      throw new Error(`Empty comic detail returned for Shinigami ID: ${mangaId}`);
    }

    const sourceId = String(item.manga_id || mangaId).trim();
    const title = truncate(cleanTitle(item.title || ''), 500) || sourceId;
    const param = slugify(title, sourceId.slice(0, 8));
    const synopsis = normalizeText(item.description || '');
    const description = synopsis ? truncate(synopsis, 500) : null;
    const genres = Array.isArray(item.taxonomy?.Genre)
      ? [...new Set(item.taxonomy.Genre.map((g) => normalizeText(g?.name)).filter(Boolean))]
      : [];
    const formatName = item.taxonomy?.Format?.[0]?.name || '';
    const author = truncate(normalizeText(item.taxonomy?.Author?.[0]?.name || ''), 255) || null;

    const chapters = await this.fetchAllChapters(sourceId);
    const latestChapterRaw = chapters.length > 0
      ? chapters[0].label
      : (item.latest_chapter_number !== undefined && item.latest_chapter_number !== null && item.latest_chapter_number !== ''
          ? `Chapter ${item.latest_chapter_number}`
          : null);
    const latestChapter = truncate(latestChapterRaw, 50);

    const result = {
      source: SOURCE,
      sourceId,
      param,
      title,
      thumbnail: item.cover_image_url || item.cover_portrait_url || null,
      description,
      synopsis: synopsis || null,
      genres,
      comicType: mapComicType(formatName),
      status: mapStatus(item.status),
      author,
      latestChapter,
      chapterCount: chapters.length,
      chapters,
      url: `${config.shinigami.baseUrl.replace(/\/+$/, '')}/series/${sourceId}`
    };

    logger.debug(`[Shinigami] Comic detail scraped: ${title} (${chapters.length} chapters)`);
    return result;
  },

  /**
   * Scrape only chapters for a comic.
   *
   * @param {string|object} identifier
   * @returns {Promise<Array>}
   */
  async scrapeChaptersOnly(identifier) {
    const mangaId = extractShinigamiId(identifier);
    if (!mangaId) {
      throw new Error('Shinigami comic ID (manga_id) is required');
    }
    return this.fetchAllChapters(mangaId);
  }
};

module.exports = ShinigamiComicDetailScraper;
