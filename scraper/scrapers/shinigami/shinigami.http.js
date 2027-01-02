/**
 * ===========================================
 * AF-Komik Scraper - Shinigami HTTP & Helpers
 * ===========================================
 *
 * Shared HTTP client and normalization utilities for Shinigami
 * (domain configured via SHINIGAMI_BASE_URL, e.g. https://s2.shinigami.mx,
 * via internal API SHINIGAMI_API_URL / https://api.shinigami.io/v1).
 *
 * Patterns adapted from:
 * - KanekiCraynet/api-manga (Shinigami API, UA rotation, CF detection)
 * - VernSG/Komiku-Rest-Api (cf-mitigated, CF_CLEARANCE, text/title helpers)
 */

const axios = require('axios');
const config = require('../../config/scraper.config');
const logger = require('../../config/logger');
const { withRetry } = require('../../utils/retry');
const { getBranchContext } = require('../../utils/branchContext');
const { isProxyOrBlockError } = require('../../utils/proxyManager');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLOUDFLARE_STATUS_CODES = new Set([403, 429, 503, 520, 521, 522, 523, 524, 525, 526]);
const CLOUDFLARE_BODY_REGEX = /just a moment|attention required|please wait|checking your browser|cf-browser-verification|cf_chl_opt|challenge-platform|captcha|hcaptcha|recaptcha/i;

let userAgentIndex = 0;

/**
 * Error thrown when Cloudflare blocks an upstream request.
 */
class CloudflareBlockError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'CloudflareBlockError';
    this.code = 'CLOUDFLARE_BLOCK';
    this.isCloudflare = true;
    this.details = details;
  }
}

/**
 * Get the next User-Agent string (rotates through config.shinigami.userAgents).
 * Respects SCRAPER_USER_AGENT env override if set.
 * @returns {string}
 */
const getNextUserAgent = () => {
  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  if (envUa) {
    return envUa;
  }

  const pool = config.shinigami.userAgents || [config.http.userAgent];
  const ua = pool[userAgentIndex % pool.length];
  userAgentIndex = (userAgentIndex + 1) % pool.length;
  return ua;
};

/**
 * Detect whether an Axios response or error was blocked by Cloudflare.
 * @param {object} responseOrError
 * @returns {boolean}
 */
const isCloudflareBlock = (responseOrError) => {
  if (!responseOrError) return false;

  const response = responseOrError.response ? responseOrError.response : responseOrError;
  const status = response.status;
  const headers = response.headers || {};
  const data = response.data;

  // Explicit Cloudflare mitigation header
  if (headers['cf-mitigated']) {
    return true;
  }

  const bodyIsString = typeof data === 'string';
  const hasChallengeBody = bodyIsString && CLOUDFLARE_BODY_REGEX.test(data);

  if (hasChallengeBody && CLOUDFLARE_STATUS_CODES.has(status)) {
    return true;
  }

  // Non-JSON HTML response with Cloudflare challenge markers even on 200
  if (hasChallengeBody && String(headers['content-type'] || '').toLowerCase().includes('text/html')) {
    return true;
  }

  // 403 / 52x from Cloudflare server without valid JSON payload
  const isCloudflareServer = String(headers.server || '').toLowerCase().includes('cloudflare') || Boolean(headers['cf-ray']);
  if (isCloudflareServer && [403, 520, 521, 522, 523, 524, 525, 526].includes(status)) {
    return true;
  }

  return false;
};

/**
 * Build standard headers for Shinigami API requests.
 * @param {object} extraHeaders
 * @returns {object}
 */
const buildHeaders = (extraHeaders = {}) => {
  const baseUrl = config.shinigami.baseUrl.replace(/\/+$/, '');
  const ctx = getBranchContext();
  const hasExplicitUa = Object.keys(extraHeaders).some(k => k.toLowerCase() === 'user-agent');
  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  const headers = {
    ...(!hasExplicitUa ? { 'User-Agent': envUa || (ctx && ctx.userAgent) || getNextUserAgent() } : {}),
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
    'Origin': baseUrl,
    'Referer': `${baseUrl}/`,
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'cross-site',
    'DNT': '1',
    'Sec-GPC': '1',
    ...extraHeaders
  };

  if (process.env.CF_CLEARANCE && !headers.Cookie) {
    headers.Cookie = `cf_clearance=${process.env.CF_CLEARANCE}`;
  }

  return headers;
};

/**
 * Fetch JSON from the Shinigami internal API with retry, UA rotation,
 * Cloudflare detection, and retcode validation.
 *
 * @param {string} endpointOrUrl - Relative API path (e.g. "/manga/list?...") or absolute URL
 * @param {object} [options]
 * @param {number} [options.timeout]
 * @param {object} [options.headers]
 * @param {string} [options.operation]
 * @param {number} [options.maxAttempts]
 * @returns {Promise<object>} Parsed JSON response body (where retcode === 0)
 */
const fetchShinigamiJson = async (endpointOrUrl, options = {}) => {
  const apiBase = config.shinigami.apiBaseUrl.replace(/\/+$/, '');
  const url = /^https?:\/\//i.test(endpointOrUrl)
    ? endpointOrUrl
    : `${apiBase}${endpointOrUrl.startsWith('/') ? '' : '/'}${endpointOrUrl}`;

  const timeout = options.timeout || config.shinigami.timeout || 30000;
  const operation = options.operation || `shinigami:${endpointOrUrl}`;

  return withRetry(async () => {
    const ctx = getBranchContext();
    let proxyEntry = null;
    let axiosProxyConfig = {};

    if (ctx && ctx.proxyManager) {
      const acquired = ctx.proxyManager.getAxiosConfigForBranch(ctx.branchId);
      proxyEntry = acquired.proxyEntry;
      axiosProxyConfig = acquired.axiosConfig;
    }

    const headers = buildHeaders(options.headers || {});
    logger.debug(`Shinigami API GET: ${url}`);

    let response;
    try {
      response = await axios.get(url, {
        timeout,
        headers,
        validateStatus: (status) => status < 500,
        decompress: true,
        maxRedirects: 5,
        ...axiosProxyConfig
      });
    } catch (error) {
      if (proxyEntry) {
        ctx.proxyManager.reportFailure(proxyEntry.id, error, { branchId: ctx.branchId });
      }
      throw error;
    }

    if (isCloudflareBlock(response)) {
      const err = new CloudflareBlockError(
        `Cloudflare protection blocked request to ${url} (HTTP ${response.status}). Set CF_CLEARANCE or retry later.`,
        { url, status: response.status }
      );
      err.statusCode = response.status;
      err.response = { status: response.status, headers: response.headers };
      if (proxyEntry) {
        ctx.proxyManager.reportFailure(proxyEntry.id, err, { branchId: ctx.branchId });
      }
      throw err;
    }

    if (response.status === 404) {
      if (proxyEntry) {
        ctx.proxyManager.reportSuccess(proxyEntry.id);
      }
      const err = new Error(`Shinigami resource not found (404): ${url}`);
      err.statusCode = 404;
      err.response = { status: 404, headers: response.headers };
      throw err;
    }

    if (response.status >= 400) {
      const err = new Error(`Shinigami API HTTP ${response.status}: ${url}`);
      err.statusCode = response.status;
      err.response = { status: response.status, headers: response.headers };
      if (proxyEntry && isProxyOrBlockError(err)) {
        ctx.proxyManager.reportFailure(proxyEntry.id, err, { branchId: ctx.branchId });
      }
      throw err;
    }

    const payload = response.data;
    if (!payload || typeof payload !== 'object') {
      throw new Error(`Invalid JSON payload received from Shinigami API: ${url}`);
    }

    // Legacy api.shngm.io returns retcode === 0; newer api.shinigami.io omits retcode and returns { data, meta }
    if (payload.retcode !== undefined && payload.retcode !== 0) {
      const err = new Error(
        `Shinigami API returned retcode=${payload.retcode} (${payload.message || 'unknown error'}) for ${url}`
      );
      err.retcode = payload.retcode;
      throw err;
    }

    if (payload.data === undefined) {
      throw new Error(`Invalid Shinigami API payload (missing "data" field): ${url}`);
    }

    if (proxyEntry) {
      ctx.proxyManager.reportSuccess(proxyEntry.id);
    }

    return payload;
  }, {
    operation,
    maxAttempts: options.maxAttempts || config.retry.maxAttempts,
    throwOnFail: true
  });
};

/**
 * Collapse whitespace and trim text.
 * @param {string} value
 * @returns {string}
 */
const normalizeText = (value) => {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
};

/**
 * Clean comic title prefixes and extra whitespace.
 * @param {string} value
 * @returns {string}
 */
const cleanTitle = (value) => {
  return normalizeText(value)
    .replace(/^Baca\s+(Komik|Manga|Manhwa|Manhua)?\s*/i, '')
    .replace(/^Komik\s+/i, '')
    .trim();
};

/**
 * Truncate string safely to max length (for MySQL VARCHAR limits).
 * @param {string|null|undefined} value
 * @param {number} maxLen
 * @returns {string|null}
 */
const truncate = (value, maxLen) => {
  if (value === null || value === undefined) return null;
  const str = String(value);
  if (str.length <= maxLen) return str;
  return str.slice(0, maxLen);
};

/**
 * Convert text into a URL-friendly lowercase slug.
 * @param {string} text
 * @param {string} [fallback='comic']
 * @returns {string}
 */
const slugify = (text, fallback = 'comic') => {
  const cleaned = normalizeText(text)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 180)
    .replace(/-+$/g, '');

  return cleaned || String(fallback || 'comic').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
};

/**
 * Check if a string is a valid UUID.
 * @param {string} str
 * @returns {boolean}
 */
const isUuid = (str) => {
  return typeof str === 'string' && UUID_REGEX.test(str.trim());
};

/**
 * Extract Shinigami manga_id or chapter_id from a URL, object, or raw ID string.
 * @param {string|object} input
 * @returns {string|null}
 */
const extractShinigamiId = (input) => {
  if (!input) return null;

  if (typeof input === 'object') {
    const candidate = input.sourceId || input.source_id || input.manga_id || input.chapter_id || input.param || null;
    return candidate ? extractShinigamiId(String(candidate)) : null;
  }

  const trimmed = String(input).trim();
  if (!trimmed) return null;

  // Match /series/<id> or /chapter/<id> anywhere in a URL or path
  const pathMatch = trimmed.match(/\/(?:series|chapter)\/([^/?#]+)/i);
  if (pathMatch) {
    return pathMatch[1].replace(/\/+$/, '');
  }

  // Strip query string / hash / trailing slashes
  const clean = trimmed.split(/[?#]/)[0].replace(/\/+$/, '');
  if (clean.includes('/')) {
    const lastSegment = clean.split('/').filter(Boolean).pop();
    return lastSegment || null;
  }

  return clean;
};

/**
 * Map Shinigami status values to MySQL komik.status ENUM:
 * ('Ongoing', 'Completed', 'Hiatus', 'Dropped')
 * @param {number|string|null|undefined} statusValue
 * @returns {string}
 */
const mapStatus = (statusValue) => {
  if (statusValue === 1 || statusValue === '1') return 'Ongoing';
  if (statusValue === 2 || statusValue === '2') return 'Completed';
  if (statusValue === 3 || statusValue === '3') return 'Hiatus';
  if (statusValue === 4 || statusValue === '4') return 'Dropped';

  const normalized = normalizeText(statusValue).toLowerCase();
  if (normalized.includes('complet') || normalized.includes('tamat') || normalized.includes('end')) {
    return 'Completed';
  }
  if (normalized.includes('hiatus')) {
    return 'Hiatus';
  }
  if (normalized.includes('drop') || normalized.includes('cancel')) {
    return 'Dropped';
  }
  return 'Ongoing';
};

/**
 * Map Shinigami format taxonomy values to MySQL komik.comic_type ENUM:
 * ('Manga', 'Manhwa', 'Manhua', 'Webtoon', 'Other')
 * @param {string|null|undefined} formatName
 * @returns {string}
 */
const mapComicType = (formatName) => {
  const normalized = normalizeText(formatName).toLowerCase();
  if (normalized.includes('manhwa')) return 'Manhwa';
  if (normalized.includes('manhua')) return 'Manhua';
  if (normalized.includes('webtoon')) return 'Webtoon';
  if (normalized.includes('manga')) return 'Manga';
  if (normalized) return 'Other';
  return 'Manga';
};

/**
 * Safely construct a full chapter image URL from Shinigami CDN parts.
 * Passes through absolute URLs unchanged.
 *
 * @param {string} baseUrl
 * @param {string} chapterPath
 * @param {string} filename
 * @returns {string|null}
 */
const joinImageUrl = (baseUrl, chapterPath, filename) => {
  if (!filename || typeof filename !== 'string') return null;

  const trimmedFile = filename.trim();
  if (!trimmedFile) return null;

  if (/^https?:\/\//i.test(trimmedFile)) {
    return trimmedFile;
  }
  if (trimmedFile.startsWith('//')) {
    return `https:${trimmedFile}`;
  }

  const cleanBase = String(baseUrl || config.shinigami.defaultImageBaseUrl).replace(/\/+$/, '');
  const cleanPath = String(chapterPath || '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  const cleanFile = trimmedFile.replace(/^\/+/, '');

  if (cleanPath) {
    return `${cleanBase}/${cleanPath}/${cleanFile}`;
  }
  return `${cleanBase}/${cleanFile}`;
};

module.exports = {
  CloudflareBlockError,
  getNextUserAgent,
  isCloudflareBlock,
  buildHeaders,
  fetchShinigamiJson,
  normalizeText,
  cleanTitle,
  truncate,
  slugify,
  isUuid,
  extractShinigamiId,
  mapStatus,
  mapComicType,
  joinImageUrl
};
