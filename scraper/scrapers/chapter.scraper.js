/**
 * ===========================================
 * AF-Komik Scraper - Komiku Chapter Scraper (v2)
 * ===========================================
 *
 * Fetches chapter images from the new Komiku API (API-first, no ?merged=1):
 * - GET {KOMIKU_BASE_URL}/api/comics/{slug}/chapters/{number}/pages
 *   with Referer: {KOMIKU_BASE_URL}/{chapterParam}
 *
 * Falls back to SSR HTML parsing ({KOMIKU_BASE_URL}/{chapterParam}) with
 * Referer: {KOMIKU_BASE_URL}/manga/{slug} when the API fails with a
 * non-ProxyExhausted error.
 */

const cheerio = require('cheerio');
const config = require('../config/scraper.config');
const logger = require('../config/logger');
const { fetchJson, fetchHtml } = require('../utils/http');
const { withRetry } = require('../utils/retry');
const { delayBetweenChapters } = require('../utils/delay');

const getBaseUrl = () => {
  return String(
    process.env.KOMIKU_BASE_URL ||
    config.komiku?.baseUrl ||
    config.baseUrl ||
    'https://komiku.to'
  ).replace(/\/+$/, '');
};

const getApiBaseUrl = () => `${getBaseUrl()}/api`;

const isProxyExhaustedError = (error) => {
  return Boolean(error && (error.isProxyExhausted || error.code === 'PROXY_EXHAUSTED'));
};

const stripToPathSlug = (raw) => {
  if (!raw) return '';
  let s = String(raw).trim().split(/[?#]/)[0];
  s = s.replace(/^https?:\/\/[^/]+/i, '');
  return s.replace(/^\/+|\/+$/g, '');
};

/**
 * Komiku Chapter Scraper
 */
const ChapterScraper = {

  /**
   * Check if URL is a valid comic page image URL.
   * Accepts any valid image CDN (img.komiku.to, image.komiku.to, img.mangaku.top, etc.)
   * while rejecting obvious site chrome (favicon, avatar, site logos).
   *
   * @param {string} url
   * @returns {boolean}
   */
  isValidImageUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed.startsWith('http') && !trimmed.startsWith('//')) return false;

    if (/\/pub\/site\/|favicon|\/avatar\//i.test(trimmed)) {
      return false;
    }

    const imageExtPattern = /\.(webp|jpg|jpeg|png|gif|avif)($|\?)/i;
    const imageCdnPattern = /(komiku|mangaku|cdn|upload|image)/i;
    return imageExtPattern.test(trimmed) || imageCdnPattern.test(trimmed);
  },

  /**
   * Normalize image URL without rewriting CDN hostnames.
   *
   * @param {string} url
   * @returns {string|null}
   */
  normalizeImageUrl(url) {
    if (!url || typeof url !== 'string') return null;
    let normalized = url.trim();
    if (!normalized) return null;

    if (normalized.startsWith('//')) {
      normalized = 'https:' + normalized;
    }

    return normalized;
  },

  /**
   * Parse chapter target identifier into { comicSlug, chapterNumber, chapterParam }.
   * Supports:
   * - New sourceId format: "copy-skills-with-affinity/16"
   * - Flat chapter slug with options.comicParam: ("copy-skills-with-affinity-chapter-16", { comicParam: "copy-skills-with-affinity" })
   * - Legacy flat chapter slug only: "i-married-the-dragon-i-killed-chapter-29"
   *
   * @param {string} target
   * @param {Object} [options={}]
   * @returns {{ comicSlug: string|null, chapterNumber: string|null, chapterParam: string|null }}
   */
  parseChapterTarget(target, options = {}) {
    const cleaned = stripToPathSlug(target);
    const optComic = options?.comicParam ? stripToPathSlug(options.comicParam) : null;
    const optChapter = options?.chapterParam ? stripToPathSlug(options.chapterParam) : null;

    // Case 1: "comic-slug/16" (or "comic-slug/chapter-16")
    if (cleaned.includes('/')) {
      const parts = cleaned.split('/').filter(Boolean);
      if (parts.length >= 2) {
        const comicSlug = optComic || parts[0];
        const rawPart = parts.slice(1).join('/');
        const strippedNum = rawPart.replace(/^(?:chapter|ch|episode|ep)-/i, '');
        const chapterNumber = strippedNum || rawPart;
        const chapterParam = optChapter || (
          /^(?:chapter|ch|episode|ep)-/i.test(rawPart)
            ? `${comicSlug}-${rawPart}`
            : `${comicSlug}-chapter-${rawPart}`
        );
        return { comicSlug, chapterNumber, chapterParam };
      }
    }

    // Case 2: options.comicParam provided and cleaned starts with "<comicParam>-"
    if (optComic && cleaned.toLowerCase().startsWith(`${optComic.toLowerCase()}-`)) {
      const rest = cleaned.slice(optComic.length + 1);
      const match = rest.match(/^(?:chapter|ch|episode|ep)-(.+)$/i);
      const chapterNumber = match ? match[1] : ((rest.match(/(\d+(?:\.\d+)?)/) || [])[1] || rest || null);
      return {
        comicSlug: optComic,
        chapterNumber,
        chapterParam: optChapter || cleaned
      };
    }

    // Case 3: legacy flat slug "<comic>-chapter-<num>"
    const legacyMatch = cleaned.match(/^(.+?)-(?:chapter|ch|episode|ep)-([0-9]+(?:\.[0-9]+)?)$/i);
    if (legacyMatch) {
      return {
        comicSlug: optComic || legacyMatch[1],
        chapterNumber: legacyMatch[2],
        chapterParam: optChapter || cleaned
      };
    }

    return {
      comicSlug: optComic || null,
      chapterNumber: null,
      chapterParam: optChapter || cleaned || null
    };
  },

  /**
   * Extract ordered page images and nav metadata from komiku.to SSR reader HTML.
   *
   * @param {string} html
   * @returns {{ images: Array<string>, prevChapter: string|null, nextChapter: string|null, comicParam: string|null }}
   */
  extractImagesFromHtml(html) {
    const $ = cheerio.load(html || '');
    const images = [];
    const seen = new Set();

    const collectFromSelector = (selector) => {
      $(selector).each((_, el) => {
        const $img = $(el);
        const src = $img.attr('src') || $img.attr('data-src');
        const normalized = this.normalizeImageUrl(src);
        if (normalized && this.isValidImageUrl(normalized) && !seen.has(normalized)) {
          seen.add(normalized);
          images.push(normalized);
        }
      });
    };

    // Primary Komiku v2 SvelteKit reader selector (preserves all data-part vertical slices in DOM order)
    collectFromSelector('[data-reader] section[data-chapter] [data-page] img');

    if (images.length === 0) {
      collectFromSelector('[data-reader] picture img');
    }
    if (images.length === 0) {
      collectFromSelector('section[data-chapter] img');
    }
    if (images.length === 0) {
      collectFromSelector('#Baca_Komik img');
    }

    const extractSlug = (href) => {
      const cleaned = stripToPathSlug(href);
      if (!cleaned) return null;
      const parts = cleaned.split('/').filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : null;
    };

    const prevHref = $('link[rel="prev"]').attr('href') || $('[data-chapter-prev]').attr('href') || null;
    const nextHref = $('link[rel="next"]').attr('href') || $('[data-chapter-next]').attr('href') || null;
    const prevChapter = extractSlug(prevHref);
    const nextChapter = extractSlug(nextHref);

    let comicParam = null;
    $('a[href*="/manga/"]').each((_, el) => {
      if (comicParam) return;
      const href = $(el).attr('href') || '';
      const match = href.match(/\/manga\/([^/?#]+)/i);
      if (match) comicParam = match[1];
    });

    return { images, prevChapter, nextChapter, comicParam };
  },

  /**
   * Scrape chapter images (API-first without ?merged=1, SSR HTML fallback).
   *
   * @param {string} target - Chapter sourceId ("slug/16") or flat chapterParam
   * @param {Object} [options={}]
   * @param {string|null} [options.comicParam=null]
   * @param {string|null} [options.chapterParam=null]
   * @returns {Promise<Object>}
   */
  async scrape(target, options = {}) {
    const { comicSlug, chapterNumber, chapterParam } = this.parseChapterTarget(target, options);
    const baseUrl = getBaseUrl();

    // 1. Primary: JSON API /api/comics/{slug}/chapters/{number}/pages (NO ?merged=1)
    if (comicSlug && chapterNumber !== null && chapterNumber !== '') {
      const apiUrl = `${getApiBaseUrl()}/comics/${encodeURIComponent(comicSlug)}/chapters/${encodeURIComponent(chapterNumber)}/pages`;
      const apiReferer = chapterParam
        ? `${baseUrl}/${chapterParam}`
        : `${baseUrl}/manga/${comicSlug}`;

      try {
        logger.debug(`[Komiku] Fetching chapter pages API: ${apiUrl}`);
        const payload = await withRetry(
          () => fetchJson(apiUrl, {
            Referer: apiReferer,
            Origin: baseUrl
          }),
          { operation: `komiku-chapter-pages-${comicSlug}-${chapterNumber}`, throwOnFail: true }
        );

        if (payload?.is_premium === true) {
          logger.warn(`[Komiku] Chapter ${chapterParam || target} is premium, skipping`);
          return {
            param: chapterParam || target,
            comicParam: comicSlug,
            images: [],
            imageCount: 0,
            isPremium: true,
            prevChapter: null,
            nextChapter: null,
            url: apiUrl
          };
        }

        if (payload?.expires_at) {
          logger.warn(`[Komiku] Chapter ${chapterParam || target} returned expiring image URLs (expires_at=${payload.expires_at})`);
        }

        const rawPages = Array.isArray(payload?.pages) ? [...payload.pages] : [];
        rawPages.sort((a, b) => {
          const pa = Number(a?.page_number) || 0;
          const pb = Number(b?.page_number) || 0;
          if (pa !== pb) return pa - pb;
          return (Number(a?.part) || 0) - (Number(b?.part) || 0);
        });

        const images = [];
        const seen = new Set();
        for (const page of rawPages) {
          const normalized = this.normalizeImageUrl(page?.src || page?.url);
          if (normalized && this.isValidImageUrl(normalized) && !seen.has(normalized)) {
            seen.add(normalized);
            images.push(normalized);
          }
        }

        if (images.length > 0) {
          logger.debug(`[Komiku] Chapter scraped via API: ${chapterParam || target} (${images.length} images)`);
          return {
            param: chapterParam || target,
            comicParam: comicSlug,
            images,
            imageCount: images.length,
            prevChapter: null,
            nextChapter: null,
            url: apiUrl
          };
        }

        logger.warn(`[Komiku] Pages API returned 0 images for ${chapterParam || target}, trying HTML fallback`);
      } catch (apiError) {
        if (isProxyExhaustedError(apiError)) {
          throw apiError;
        }
        if (!chapterParam) {
          throw apiError;
        }
        logger.warn(`[Komiku] Pages API failed for ${chapterParam || target} (${apiError.message}), trying HTML fallback`);
      }
    }

    // 2. Fallback: SSR HTML with comic detail page Referer
    if (!chapterParam) {
      throw new Error(`Unable to resolve Komiku chapter URL from target "${target}"`);
    }

    const htmlUrl = `${baseUrl}/${encodeURIComponent(chapterParam)}`;
    const htmlReferer = comicSlug ? `${baseUrl}/manga/${comicSlug}` : `${baseUrl}/`;
    logger.debug(`[Komiku] Fetching chapter HTML fallback: ${htmlUrl} (Referer: ${htmlReferer})`);

    try {
      const html = await withRetry(
        () => fetchHtml(htmlUrl, { Referer: htmlReferer }),
        { operation: `komiku-chapter-html-${chapterParam}`, throwOnFail: true }
      );

      const parsed = this.extractImagesFromHtml(html);
      logger.debug(`[Komiku] Chapter scraped via HTML: ${chapterParam} (${parsed.images.length} images)`);

      return {
        param: chapterParam,
        comicParam: parsed.comicParam || comicSlug || null,
        images: parsed.images,
        imageCount: parsed.images.length,
        prevChapter: parsed.prevChapter,
        nextChapter: parsed.nextChapter,
        url: htmlUrl
      };
    } catch (error) {
      logger.error(`[Komiku] Failed to scrape chapter ${chapterParam}: ${error.message}`);
      throw error;
    }
  },

  /**
   * Scrape multiple chapters with progress tracking.
   *
   * @param {Array} chapters
   * @param {Object} [options={}]
   * @returns {Promise<Array>}
   */
  async scrapeMultiple(chapters, { onProgress = null, onError = null, skipExisting = false } = {}) {
    const results = [];
    const total = chapters.length;

    for (let i = 0; i < total; i++) {
      const chapter = chapters[i];
      try {
        if (skipExisting && chapter.hasImages) {
          logger.debug(`Skipping chapter ${chapter.param} (already has images)`);
          continue;
        }

        const target = chapter.sourceId || chapter.source_id || chapter.param;
        const data = await this.scrape(target, {
          comicParam: chapter.comicParam || null,
          chapterParam: chapter.param || null
        });
        results.push(data);

        if (onProgress) {
          await onProgress(i + 1, total, data);
        }

        if (i < total - 1) {
          await delayBetweenChapters();
        }
      } catch (error) {
        if (isProxyExhaustedError(error)) {
          throw error;
        }
        logger.warn(`[Komiku] Failed to scrape chapter ${chapter.param}: ${error.message}`);

        if (onError) {
          await onError(chapter, error);
        }

        results.push({
          param: chapter.param,
          images: [],
          imageCount: 0,
          error: error.message
        });
      }
    }

    return results;
  },

  /**
   * Scrape images for a single chapter and return just the URLs.
   *
   * @param {string} chapterParam
   * @param {Object} [options={}]
   * @returns {Promise<Array<string>>}
   */
  async scrapeImages(chapterParam, options = {}) {
    const result = await this.scrape(chapterParam, options);
    return result.images;
  },

  /**
   * Validate that image URLs match valid image format rules.
   *
   * @param {Array<string>} imageUrls
   * @returns {Promise<Object>}
   */
  async validateImages(imageUrls) {
    const results = {
      total: imageUrls.length,
      valid: 0,
      invalid: 0,
      errors: []
    };

    for (const url of imageUrls) {
      if (this.isValidImageUrl(url)) {
        results.valid++;
      } else {
        results.invalid++;
        results.errors.push(url);
      }
    }

    return results;
  }
};

module.exports = ChapterScraper;
