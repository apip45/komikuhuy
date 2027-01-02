/**
 * ===========================================
 * AF-Komik Scraper - Provider Factory
 * ===========================================
 *
 * Central registry for scraper providers (komiku, shinigami).
 * Keeps CLI scripts decoupled from source-specific implementations.
 */

const KomikuComicListScraper = require('./comicList.scraper');
const KomikuComicDetailScraper = require('./comicDetail.scraper');
const KomikuChapterScraper = require('./chapter.scraper');
const shinigamiProvider = require('./shinigami');

const DEFAULT_SOURCE = 'komiku';

const providers = {
  komiku: {
    name: 'komiku',
    label: 'Komiku (komiku.to)',
    ComicListScraper: KomikuComicListScraper,
    ComicDetailScraper: KomikuComicDetailScraper,
    ChapterScraper: KomikuChapterScraper
  },
  shinigami: shinigamiProvider
};

/**
 * Get list of supported source names.
 * @returns {string[]}
 */
const getSupportedSources = () => Object.keys(providers);

/**
 * Check if a source name is valid.
 * @param {string} source
 * @returns {boolean}
 */
const isValidSource = (source) => {
  if (!source || typeof source !== 'string') return false;
  return Object.prototype.hasOwnProperty.call(providers, source.trim().toLowerCase());
};

/**
 * Retrieve a provider bundle by source name.
 * Throws a descriptive error for unknown sources.
 *
 * @param {string} [source='komiku']
 * @returns {object}
 */
const getProvider = (source = DEFAULT_SOURCE) => {
  const normalized = String(source || DEFAULT_SOURCE).trim().toLowerCase();
  const provider = providers[normalized];
  if (!provider) {
    throw new Error(
      `Unsupported scraper source "${source}". Supported sources: ${getSupportedSources().join(', ')}`
    );
  }
  return provider;
};

/**
 * Resolve the identifier passed to ComicDetailScraper.scrape().
 * Uses external sourceId (UUID) when available, otherwise falls back to param.
 *
 * @param {object|string} comic
 * @returns {string|null}
 */
const getDetailTarget = (comic) => {
  if (!comic) return null;
  if (typeof comic === 'string') return comic;
  return comic.sourceId || comic.source_id || comic.param || null;
};

/**
 * Resolve the identifier passed to ChapterScraper.scrape().
 * Uses external sourceId (UUID) when available, otherwise falls back to param.
 *
 * @param {object|string} chapter
 * @returns {string|null}
 */
const getChapterTarget = (chapter) => {
  if (!chapter) return null;
  if (typeof chapter === 'string') return chapter;
  return chapter.sourceId || chapter.source_id || chapter.param || null;
};

module.exports = {
  DEFAULT_SOURCE,
  providers,
  getSupportedSources,
  isValidSource,
  getProvider,
  getDetailTarget,
  getChapterTarget
};
