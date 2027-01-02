/**
 * ===========================================
 * AF-Komik Scraper - Komiku Comic Detail Scraper (v2)
 * ===========================================
 *
 * Fetches full comic metadata and complete chapter list from the new Komiku API:
 * - GET {KOMIKU_BASE_URL}/api/comics/{slug}/
 * - GET {KOMIKU_BASE_URL}/api/comics/{slug}/chapters
 *
 * Falls back to SSR HTML parsing ({KOMIKU_BASE_URL}/manga/{slug}) when the
 * JSON API fails with a non-ProxyExhausted error.
 */

const cheerio = require('cheerio');
const config = require('../config/scraper.config');
const logger = require('../config/logger');
const { fetchJson, fetchHtml } = require('../utils/http');
const { withRetry } = require('../utils/retry');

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

const mapComicType = (raw) => {
  const text = String(raw || '').trim();
  if (/manhwa/i.test(text)) return 'Manhwa';
  if (/manhua/i.test(text)) return 'Manhua';
  if (/webtoon|web\s*comic/i.test(text)) return 'Webtoon';
  if (/manga/i.test(text)) return 'Manga';
  if (/lainnya|other/i.test(text)) return 'Other';
  return 'Manga';
};

const mapStatus = (raw) => {
  const text = String(raw || '').trim();
  if (/completed|tamat|end|finished/i.test(text)) return 'Completed';
  if (/hiatus/i.test(text)) return 'Hiatus';
  if (/dropped|cancel/i.test(text)) return 'Dropped';
  return 'Ongoing';
};

const parseSafeDate = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return isNaN(date.getTime()) ? null : date;
};

const extractTermNames = (list) => {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => (typeof item === 'string' ? item : item?.name || '').trim())
    .filter(Boolean);
};

/**
 * Komiku Comic Detail Scraper
 */
const ComicDetailScraper = {

  /**
   * Extract comic slug from raw slug, relative path, or full URL.
   *
   * @param {string|Object} input
   * @returns {string|null}
   */
  extractComicSlug(input) {
    if (!input) return null;
    const raw = typeof input === 'object'
      ? (input.sourceId || input.source_id || input.param || input.slug || '')
      : String(input);
    const cleaned = String(raw).trim().split(/[?#]/)[0].replace(/\/+$/, '');
    if (!cleaned) return null;

    const mangaMatch = cleaned.match(/\/manga\/([^/]+)$/i);
    if (mangaMatch) return mangaMatch[1];

    const apiMatch = cleaned.match(/\/api\/comics\/([^/]+)/i);
    if (apiMatch) return apiMatch[1];

    if (!cleaned.includes('/') && !cleaned.includes(':')) {
      return cleaned;
    }

    const parts = cleaned.split('/').filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : null;
  },

  /**
   * Extract chapter param from URL
   * Example: /da-xiang-wuxing-chapter-290 -> da-xiang-wuxing-chapter-290
   *
   * @param {string} url
   * @returns {string|null}
   */
  extractChapterParam(url) {
    if (!url) return null;
    const cleaned = String(url).trim().split(/[?#]/)[0].replace(/\/+$/, '');
    const match = cleaned.match(/\/([^/]+)$/);
    return match ? match[1] : null;
  },

  /**
   * Parse chapter label to extract clean label and numeric value.
   *
   * @param {string} label
   * @returns {{ label: string, number: number }}
   */
  parseChapterLabel(label) {
    if (!label) return { label: 'Unknown', number: 0 };
    const cleanLabel = String(label).trim();
    const numberMatch = cleanLabel.match(/(?:chapter|ch\.?|episode|ep\.?)[-\s]*(\d+(?:\.\d+)?)/i)
      || cleanLabel.match(/(\d+(?:\.\d+)?)/);
    const number = numberMatch ? parseFloat(numberMatch[1]) : 0;
    return {
      label: cleanLabel,
      number
    };
  },

  /**
   * Parse release date from relative Indonesian text or ISO/date string.
   *
   * @param {string} dateText
   * @returns {Date|null}
   */
  parseReleaseDate(dateText) {
    if (!dateText) return null;

    const direct = parseSafeDate(dateText);
    if (direct) return direct;

    const text = String(dateText).trim().toLowerCase();
    const now = new Date();

    if (text.includes('detik')) return new Date(now.getTime() - (parseInt(text, 10) || 0) * 1000);
    if (text.includes('menit')) return new Date(now.getTime() - (parseInt(text, 10) || 0) * 60 * 1000);
    if (text.includes('jam')) return new Date(now.getTime() - (parseInt(text, 10) || 0) * 60 * 60 * 1000);
    if (text.includes('hari')) return new Date(now.getTime() - (parseInt(text, 10) || 0) * 24 * 60 * 60 * 1000);
    if (text.includes('minggu')) return new Date(now.getTime() - (parseInt(text, 10) || 0) * 7 * 24 * 60 * 60 * 1000);
    if (text.includes('bulan')) return new Date(now.setMonth(now.getMonth() - (parseInt(text, 10) || 0)));
    if (text.includes('tahun')) return new Date(now.setFullYear(now.getFullYear() - (parseInt(text, 10) || 0)));

    return null;
  },

  /**
   * Parse date string in DD/MM/YYYY format or fallback to parseReleaseDate.
   *
   * @param {string} dateStr
   * @returns {Date|null}
   */
  parseDateString(dateStr) {
    if (!dateStr) return null;
    const parts = String(dateStr).split('/');
    if (parts.length === 3) {
      const [day, month, year] = parts;
      if (day && month && year) {
        const parsed = parseSafeDate(`${year}-${month}-${day}`);
        if (parsed) return parsed;
      }
    }
    return this.parseReleaseDate(dateStr);
  },

  /**
   * Normalize chapters returned by /api/comics/{slug}/chapters.
   * Automatically skips chapters with is_premium === true.
   *
   * @param {Array} rawChapters
   * @param {string} comicSlug
   * @returns {{ chapters: Array, skippedPremium: number }}
   */
  normalizeApiChapters(rawChapters = [], comicSlug) {
    if (!Array.isArray(rawChapters) || rawChapters.length === 0) {
      return { chapters: [], skippedPremium: 0 };
    }

    const baseUrl = getBaseUrl();
    const seenParams = new Set();
    const chapters = [];
    let skippedPremium = 0;

    for (const ch of rawChapters) {
      if (!ch) continue;
      if (ch.is_premium === true) {
        skippedPremium++;
        continue;
      }

      const hasNumber = ch.number !== undefined && ch.number !== null && String(ch.number).trim() !== '';
      const rawSlug = ch.slug ? String(ch.slug).trim().replace(/^\/+|\/+$/g, '') : '';
      const chSlug = rawSlug || (hasNumber ? `chapter-${ch.number}` : `chapter-${ch.id}`);
      const numericVal = hasNumber && Number.isFinite(Number(ch.number))
        ? Number(ch.number)
        : this.parseChapterLabel(chSlug).number;

      const labelNumber = hasNumber ? String(ch.number).trim() : String(numericVal);
      const label = truncate(`Chapter ${labelNumber}`, 100);

      let param = truncate(`${comicSlug}-${chSlug}`, 255);
      if (seenParams.has(param) && ch.id) {
        param = truncate(`${comicSlug}-${chSlug}-${ch.id}`, 255);
      }
      if (!param || seenParams.has(param)) continue;
      seenParams.add(param);

      const sourceIdPart = hasNumber ? String(ch.number).trim() : chSlug;
      const sourceId = truncate(`${comicSlug}/${sourceIdPart}`, 255);

      chapters.push({
        sourceId,
        param,
        label,
        number: numericVal,
        releaseDate: parseSafeDate(ch.published_at),
        url: `${baseUrl}/${param}`
      });
    }

    chapters.sort((a, b) => b.number - a.number);
    return { chapters, skippedPremium };
  },

  /**
   * Fetch all chapters via JSON API (follows redirect if present).
   *
   * @param {string} slug
   * @param {number} [depth=0]
   * @returns {Promise<{ slug: string, chapters: Array, skippedPremium: number }>}
   */
  async fetchChaptersApi(slug, depth = 0) {
    const baseUrl = getBaseUrl();
    const url = `${getApiBaseUrl()}/comics/${encodeURIComponent(slug)}/chapters`;

    const payload = await withRetry(
      () => fetchJson(url, {
        Referer: `${baseUrl}/manga/${slug}`,
        Origin: baseUrl
      }),
      { operation: `komiku-chapters-${slug}`, throwOnFail: true }
    );

    if (payload?.redirect && depth < 2) {
      const redirectedSlug = this.extractComicSlug(payload.redirect);
      if (redirectedSlug && redirectedSlug !== slug) {
        logger.debug(`[Komiku] Chapters endpoint redirected ${slug} -> ${redirectedSlug}`);
        return this.fetchChaptersApi(redirectedSlug, depth + 1);
      }
    }

    const rawChapters = Array.isArray(payload?.chapters) ? payload.chapters : [];
    const { chapters, skippedPremium } = this.normalizeApiChapters(rawChapters, slug);
    if (skippedPremium > 0) {
      logger.info(`[Komiku] [${slug}] Skipped ${skippedPremium} premium chapter(s)`);
    }

    return { slug, chapters, skippedPremium };
  },

  /**
   * Parse comic detail metadata and SSR chapter rows from komiku.to HTML (fallback).
   *
   * @param {string} html
   * @param {string} slug
   * @returns {Object}
   */
  parseDetailFromHtml(html, slug) {
    const baseUrl = getBaseUrl();
    const $ = cheerio.load(html || '');

    let ldSeries = null;
    let ldBreadcrumbType = '';
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const parsed = JSON.parse($(el).html() || '{}');
        if (parsed && parsed['@type'] === 'ComicSeries') {
          ldSeries = parsed;
        } else if (parsed && parsed['@type'] === 'BreadcrumbList' && Array.isArray(parsed.itemListElement)) {
          const item2 = parsed.itemListElement.find(it => Number(it?.position) === 2);
          if (item2 && item2.name) ldBreadcrumbType = String(item2.name).trim();
        }
      } catch (e) {
        // Ignore invalid JSON-LD blocks
      }
    });

    const rawTitle = ldSeries?.name
      || $('#comic-title').text().trim()
      || $('h1').first().text().trim()
      || slug;
    const title = truncate(rawTitle.replace(/^Komik\s+/i, '').trim() || slug, 500);

    const thumbnail = (typeof ldSeries?.image === 'string' && ldSeries.image.trim())
      || $('meta[property="og:image"]').attr('content')
      || $('.comic-cover img').first().attr('src')
      || null;

    const synopsis = $('[data-comic-synopsis]').text().trim()
      || ldSeries?.description
      || $('[data-summary-text]').text().trim()
      || '';

    const description = $('[data-summary-text]').text().trim()
      || $('meta[name="description"]').attr('content')
      || (synopsis ? synopsis.split('\n')[0].slice(0, 500) : '');

    let statusText = '';
    let typeText = ldBreadcrumbType;
    const genres = Array.isArray(ldSeries?.genre)
      ? ldSeries.genre.map(g => String(g).trim()).filter(Boolean)
      : [];

    $('[data-summary-details] dt').each((_, el) => {
      const label = $(el).text().trim().toLowerCase();
      const $dd = $(el).next('dd');
      if (label.includes('status')) {
        statusText = $dd.text().trim();
      } else if (label.includes('tipe') || label.includes('type')) {
        typeText = $dd.text().trim();
      } else if (label.includes('genre') && genres.length === 0) {
        $dd.find('a').each((__, a) => {
          const g = $(a).text().trim();
          if (g && !genres.includes(g)) genres.push(g);
        });
      }
    });

    const chapters = [];
    const seenParams = new Set();
    $('[data-chapter-list] li.chapter-row a[href]').each((_, el) => {
      const $link = $(el);
      const href = $link.attr('href');
      const chapterParam = this.extractChapterParam(href);
      if (!chapterParam || seenParams.has(chapterParam)) return;
      seenParams.add(chapterParam);

      const labelText = $link.find('.visit').text().trim() || $link.text().trim();
      const { label, number } = this.parseChapterLabel(labelText);
      const dateAttr = $link.find('time').attr('datetime') || '';
      const releaseDate = this.parseReleaseDate(dateAttr);
      const sourceId = truncate(`${slug}/${number}`, 255);

      chapters.push({
        sourceId,
        param: truncate(chapterParam, 255),
        label: truncate(label || `Chapter ${number}`, 100),
        number,
        releaseDate,
        url: href.startsWith('http') ? href : `${baseUrl}${href.startsWith('/') ? '' : '/'}${href}`
      });
    });

    chapters.sort((a, b) => b.number - a.number);

    return {
      source: SOURCE,
      sourceId: slug,
      param: slug,
      title,
      thumbnail,
      description: truncate(description, 2000) || null,
      synopsis: synopsis || null,
      genres: [...new Set(genres)],
      comicType: mapComicType(typeText),
      status: mapStatus(statusText),
      author: null,
      latestChapter: chapters.length > 0 ? truncate(chapters[0].label, 50) : null,
      chapterCount: chapters.length,
      chapters,
      url: `${baseUrl}/manga/${slug}`
    };
  },

  /**
   * Scrape full comic detail + complete chapter list.
   *
   * @param {string|Object} identifier - Comic slug, URL, or comic record
   * @param {number} [depth=0] - Internal redirect recursion guard
   * @returns {Promise<Object>}
   */
  async scrape(identifier, depth = 0) {
    const slug = this.extractComicSlug(identifier);
    if (!slug) {
      throw new Error('Komiku comic slug is required');
    }

    const baseUrl = getBaseUrl();
    const apiUrl = `${getApiBaseUrl()}/comics/${encodeURIComponent(slug)}/`;
    logger.debug(`[Komiku] Scraping comic detail: ${slug}`);

    let detail = null;
    let htmlFallbackCache = null;

    // 1. Primary: JSON API metadata
    try {
      const payload = await withRetry(
        () => fetchJson(apiUrl, {
          Referer: baseUrl,
          Origin: baseUrl
        }),
        { operation: `komiku-detail-${slug}`, throwOnFail: true }
      );

      if (payload?.redirect && depth < 2) {
        const redirectedSlug = this.extractComicSlug(payload.redirect);
        if (redirectedSlug && redirectedSlug !== slug) {
          logger.debug(`[Komiku] Detail endpoint redirected ${slug} -> ${redirectedSlug}`);
          return this.scrape(redirectedSlug, depth + 1);
        }
      }

      const comic = payload?.comic || payload;
      if (!comic || (!comic.title && !comic.slug)) {
        throw new Error(`Invalid detail payload for "${slug}"`);
      }

      const resolvedSlug = truncate(comic.slug || slug, 255);
      const title = truncate(comic.title || resolvedSlug, 500);
      const synopsis = comic.synopsis ? String(comic.synopsis).trim() : '';
      const summary = comic.summary ? String(comic.summary).trim() : '';
      const description = summary || (synopsis ? synopsis.split('\n')[0].slice(0, 500) : '');

      const genres = [
        ...new Set([
          ...extractTermNames(comic.genres),
          ...extractTermNames(comic.terms?.genre)
        ])
      ];

      const typeRaw = comic.type?.name || comic.terms?.tipe?.[0]?.name || '';
      const statusRaw = comic.status?.name || comic.terms?.status?.[0]?.name || '';
      const authorRaw = (comic.creator && typeof comic.creator === 'object')
        ? comic.creator.name
        : (typeof comic.creator === 'string' ? comic.creator : null);

      const latestFromMeta = comic.latest_chapter?.number !== undefined && comic.latest_chapter?.number !== null
        ? truncate(`Chapter ${comic.latest_chapter.number}`, 50)
        : null;

      detail = {
        source: SOURCE,
        sourceId: resolvedSlug,
        param: resolvedSlug,
        title,
        thumbnail: pickThumbnailUrl(comic.thumbnail, comic.cover_photo || null),
        description: truncate(description, 2000) || null,
        synopsis: synopsis || summary || null,
        genres,
        comicType: mapComicType(typeRaw),
        status: mapStatus(statusRaw),
        author: truncate(authorRaw, 255) || null,
        latestChapter: latestFromMeta,
        chapters: [],
        chapterCount: 0,
        url: `${baseUrl}/manga/${resolvedSlug}`
      };
    } catch (apiError) {
      if (isProxyExhaustedError(apiError)) {
        throw apiError;
      }

      logger.warn(`[Komiku] Detail API failed for ${slug} (${apiError.message}), falling back to SSR HTML`);
      const htmlUrl = `${baseUrl}/manga/${encodeURIComponent(slug)}`;
      const html = await withRetry(
        () => fetchHtml(htmlUrl, { Referer: baseUrl }),
        { operation: `komiku-detail-html-${slug}`, throwOnFail: true }
      );
      htmlFallbackCache = this.parseDetailFromHtml(html, slug);
      detail = { ...htmlFallbackCache, chapters: [], chapterCount: 0 };
    }

    // 2. Fetch complete chapter list via API (avoids 60-chapter SSR truncation)
    try {
      const chRes = await this.fetchChaptersApi(detail.param);
      detail.chapters = chRes.chapters;
      detail.chapterCount = chRes.chapters.length;
    } catch (chError) {
      if (isProxyExhaustedError(chError)) {
        throw chError;
      }

      logger.warn(`[Komiku] Chapters API failed for ${detail.param} (${chError.message}), using HTML fallback`);
      if (htmlFallbackCache && htmlFallbackCache.chapters.length > 0) {
        detail.chapters = htmlFallbackCache.chapters;
        detail.chapterCount = htmlFallbackCache.chapters.length;
      } else {
        const htmlUrl = `${baseUrl}/manga/${encodeURIComponent(detail.param)}`;
        const html = await withRetry(
          () => fetchHtml(htmlUrl, { Referer: baseUrl }),
          { operation: `komiku-chapters-html-${detail.param}`, throwOnFail: true }
        );
        const parsedHtml = this.parseDetailFromHtml(html, detail.param);
        detail.chapters = parsedHtml.chapters;
        detail.chapterCount = parsedHtml.chapters.length;
      }
    }

    if (detail.chapters.length > 0) {
      detail.latestChapter = truncate(detail.chapters[0].label, 50);
    }

    logger.debug(`[Komiku] Comic detail scraped: ${detail.title} (${detail.chapters.length} chapters)`);
    return detail;
  },

  /**
   * Scrape only chapter list for a comic (fast API call).
   *
   * @param {string|Object} param
   * @returns {Promise<Array>}
   */
  async scrapeChaptersOnly(param) {
    const slug = this.extractComicSlug(param);
    if (!slug) {
      throw new Error('Komiku comic slug is required');
    }
    const { chapters } = await this.fetchChaptersApi(slug);
    return chapters;
  },

  /**
   * Scrape multiple comics with progress tracking.
   *
   * @param {Array} comics
   * @param {Object} [options={}]
   * @returns {Promise<Array>}
   */
  async scrapeMultiple(comics, { onProgress = null, onError = null } = {}) {
    const results = [];
    const total = comics.length;

    for (let i = 0; i < total; i++) {
      const comic = comics[i];
      try {
        const detail = await this.scrape(comic.sourceId || comic.param);
        results.push(detail);

        if (onProgress) {
          await onProgress(i + 1, total, detail);
        }
      } catch (error) {
        if (isProxyExhaustedError(error)) {
          throw error;
        }
        logger.warn(`[Komiku] Failed to scrape ${comic.param}: ${error.message}`);

        if (onError) {
          await onError(comic, error);
        }

        results.push({
          param: comic.param,
          title: comic.title || comic.param,
          error: error.message
        });
      }
    }

    return results;
  }
};

module.exports = ComicDetailScraper;
