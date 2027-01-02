/**
 * ===========================================
 * AF-Komik Scraper - HTTP Client
 * ===========================================
 * 
 * Configured axios instance for web scraping.
 * Includes timeout, headers, and response handling.
 */

const axios = require('axios');
const config = require('../config/scraper.config');
const logger = require('../config/logger');
const { getBranchContext } = require('./branchContext');
const { isProxyOrBlockError } = require('./proxyManager');

const CLOUDFLARE_STATUS_CODES = new Set([403, 429, 503, 520, 521, 522, 523, 524, 525, 526]);
const CLOUDFLARE_BODY_REGEX = /just a moment|attention required|please wait|checking your browser|cf-browser-verification|cf_chl_opt|challenge-platform|captcha|hcaptcha|recaptcha/i;

/**
 * Find a header key in an object case-insensitively.
 *
 * @param {Object} headers
 * @param {string} targetLower
 * @returns {string|null}
 */
const findHeaderKey = (headers, targetLower) => {
  if (!headers || typeof headers !== 'object') return null;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return key;
  }
  return null;
};

/**
 * Merge header objects case-insensitively so keys like `referer` and `Referer`
 * or `user-agent` and `User-Agent` never duplicate or conflict.
 *
 * @param {Object} baseHeaders
 * @param {Object} extraHeaders
 * @returns {Object}
 */
const mergeHeadersCaseInsensitive = (baseHeaders = {}, extraHeaders = {}) => {
  const result = {};
  const keyMap = new Map(); // lower -> canonical key currently in result

  const apply = (source) => {
    if (!source || typeof source !== 'object') return;
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      const existingKey = keyMap.get(lower);
      if (existingKey && existingKey !== key) {
        delete result[existingKey];
      }
      result[key] = value;
      keyMap.set(lower, key);
    }
  };

  apply(baseHeaders);
  apply(extraHeaders);
  return result;
};

/**
 * Resolve User-Agent with consistent precedence:
 * 1. Explicit header in extraHeaders
 * 2. process.env.SCRAPER_USER_AGENT (trimmed)
 * 3. Branch context ctx.userAgent
 * 4. config.http.userAgent
 *
 * @param {Object} [extraHeaders={}]
 * @param {Object|null} [ctx=null]
 * @returns {string}
 */
const resolveUserAgent = (extraHeaders = {}, ctx = null) => {
  const explicitKey = findHeaderKey(extraHeaders, 'user-agent');
  if (explicitKey) {
    const explicitVal = String(extraHeaders[explicitKey] || '').trim();
    if (explicitVal) return explicitVal;
  }

  const envUa = (process.env.SCRAPER_USER_AGENT || '').trim();
  if (envUa) return envUa;

  if (ctx && ctx.userAgent) {
    return String(ctx.userAgent).trim();
  }

  return config.http.userAgent;
};

/**
 * Detect whether an Axios response looks like a Cloudflare challenge/block.
 *
 * @param {Object} response
 * @param {Object} [opts={}]
 * @param {boolean} [opts.expectJson=false]
 * @returns {boolean}
 */
const isCloudflareResponse = (response, { expectJson = false } = {}) => {
  if (!response) return false;

  const status = Number(response.status || 0);
  const headers = response.headers || {};
  const data = response.data;

  if (headers['cf-mitigated']) {
    return true;
  }

  const bodyIsString = typeof data === 'string';
  const hasChallengeBody = bodyIsString && CLOUDFLARE_BODY_REGEX.test(data);
  const contentType = String(headers['content-type'] || '').toLowerCase();

  if (hasChallengeBody && CLOUDFLARE_STATUS_CODES.has(status)) {
    return true;
  }

  if (hasChallengeBody && contentType.includes('text/html') && (expectJson || status >= 400 || status === 200)) {
    return true;
  }

  const isCloudflareServer = String(headers.server || '').toLowerCase().includes('cloudflare') || Boolean(headers['cf-ray']);
  if (isCloudflareServer && [403, 520, 521, 522, 523, 524, 525, 526].includes(status)) {
    return true;
  }

  return false;
};

/**
 * Build a Cloudflare block Error compatible with proxyManager & retry utilities.
 *
 * @param {string} url
 * @param {Object} response
 * @returns {Error}
 */
const createCloudflareError = (url, response) => {
  const status = response?.status || 403;
  const err = new Error(`Cloudflare protection blocked request to ${url} (HTTP ${status}).`);
  err.name = 'CloudflareBlockError';
  err.code = 'CLOUDFLARE_BLOCK';
  err.isCloudflare = true;
  err.statusCode = status;
  err.response = { status, headers: response?.headers || {} };
  return err;
};

/**
 * Create configured axios instance
 */
const httpClient = axios.create({
  timeout: config.http.timeout,
  headers: {
    'User-Agent': config.http.userAgent,
    ...config.http.headers
  },
  // Don't throw on non-2xx status
  validateStatus: (status) => status < 500,
  // Decompress responses automatically
  decompress: true,
  // Follow redirects
  maxRedirects: 5
});

/**
 * Request interceptor for logging
 */
httpClient.interceptors.request.use(
  (requestConfig) => {
    logger.debug(`HTTP Request: ${requestConfig.method?.toUpperCase()} ${requestConfig.url}`);
    return requestConfig;
  },
  (error) => {
    logger.error(`HTTP Request Error: ${error.message}`);
    return Promise.reject(error);
  }
);

/**
 * Response interceptor for logging
 */
httpClient.interceptors.response.use(
  (response) => {
    logger.debug(`HTTP Response: ${response.status} ${response.config.url}`, {
      contentLength: response.headers['content-length'] || 'unknown'
    });
    return response;
  },
  (error) => {
    if (error.code === 'ECONNABORTED') {
      logger.error(`HTTP Timeout: ${error.config?.url}`);
    } else if (error.response) {
      logger.error(`HTTP Error ${error.response.status}: ${error.config?.url}`);
    } else {
      logger.error(`HTTP Error: ${error.message}`);
    }
    return Promise.reject(error);
  }
);

/**
 * Fetch HTML content from a URL
 * 
 * @param {string} url - URL to fetch
 * @param {Object} extraHeaders - Additional headers to merge
 * @returns {Promise<string>} HTML content
 */
const fetchHtml = async (url, extraHeaders = {}) => {
  const ctx = getBranchContext();
  let proxyEntry = null;
  let axiosProxyConfig = {};

  if (ctx && ctx.proxyManager) {
    const acquired = ctx.proxyManager.getAxiosConfigForBranch(ctx.branchId);
    proxyEntry = acquired.proxyEntry;
    axiosProxyConfig = acquired.axiosConfig;
  }

  const options = {
    ...axiosProxyConfig,
    headers: mergeHeadersCaseInsensitive(
      {
        ...config.http.headers,
        'User-Agent': resolveUserAgent(extraHeaders, ctx)
      },
      extraHeaders
    )
  };

  let response;
  try {
    response = await httpClient.get(url, {
      responseType: 'text',
      ...options
    });
  } catch (error) {
    if (proxyEntry) {
      ctx.proxyManager.reportFailure(proxyEntry.id, error, { branchId: ctx.branchId });
    }
    throw error;
  }

  if (isCloudflareResponse(response, { expectJson: false })) {
    const cfErr = createCloudflareError(url, response);
    if (proxyEntry) {
      ctx.proxyManager.reportFailure(proxyEntry.id, cfErr, { branchId: ctx.branchId });
    }
    throw cfErr;
  }

  if (response.status === 404) {
    if (proxyEntry) {
      ctx.proxyManager.reportSuccess(proxyEntry.id);
    }
    const err = new Error(`Page not found: ${url}`);
    err.statusCode = 404;
    err.response = { status: 404, headers: response.headers };
    throw err;
  }

  if (response.status >= 400) {
    const err = new Error(`HTTP ${response.status}: ${url}`);
    err.statusCode = response.status;
    err.response = { status: response.status, headers: response.headers };
    if (proxyEntry && isProxyOrBlockError(err)) {
      ctx.proxyManager.reportFailure(proxyEntry.id, err, { branchId: ctx.branchId });
    }
    throw err;
  }

  if (proxyEntry) {
    ctx.proxyManager.reportSuccess(proxyEntry.id);
  }

  return response.data;
};

/**
 * Fetch and parse JSON content from a URL (absolute or relative to config.baseUrl).
 * Uses responseType: 'text' so Cloudflare HTML challenge pages are detected cleanly
 * before JSON.parse().
 *
 * @param {string} urlOrPath - Absolute URL or path relative to config.baseUrl
 * @param {Object} [extraHeaders={}] - Additional headers (e.g. Referer, Origin)
 * @returns {Promise<any>} Parsed JSON response body
 */
const fetchJson = async (urlOrPath, extraHeaders = {}) => {
  const baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');
  const url = /^https?:\/\//i.test(urlOrPath)
    ? urlOrPath
    : `${baseUrl}${String(urlOrPath || '').startsWith('/') ? '' : '/'}${urlOrPath || ''}`;

  const ctx = getBranchContext();
  let proxyEntry = null;
  let axiosProxyConfig = {};

  if (ctx && ctx.proxyManager) {
    const acquired = ctx.proxyManager.getAxiosConfigForBranch(ctx.branchId);
    proxyEntry = acquired.proxyEntry;
    axiosProxyConfig = acquired.axiosConfig;
  }

  const baseJsonHeaders = {
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
    'User-Agent': resolveUserAgent(extraHeaders, ctx)
  };

  const options = {
    ...axiosProxyConfig,
    headers: mergeHeadersCaseInsensitive(baseJsonHeaders, extraHeaders)
  };

  let response;
  try {
    response = await httpClient.get(url, {
      responseType: 'text',
      ...options
    });
  } catch (error) {
    if (proxyEntry) {
      ctx.proxyManager.reportFailure(proxyEntry.id, error, { branchId: ctx.branchId });
    }
    throw error;
  }

  if (isCloudflareResponse(response, { expectJson: true })) {
    const cfErr = createCloudflareError(url, response);
    if (proxyEntry) {
      ctx.proxyManager.reportFailure(proxyEntry.id, cfErr, { branchId: ctx.branchId });
    }
    throw cfErr;
  }

  if (response.status === 404) {
    if (proxyEntry) {
      ctx.proxyManager.reportSuccess(proxyEntry.id);
    }
    const err = new Error(`Resource not found (404): ${url}`);
    err.statusCode = 404;
    err.response = { status: 404, headers: response.headers };
    throw err;
  }

  if (response.status >= 400) {
    const err = new Error(`HTTP ${response.status}: ${url}`);
    err.statusCode = response.status;
    err.response = { status: response.status, headers: response.headers };
    if (proxyEntry && isProxyOrBlockError(err)) {
      ctx.proxyManager.reportFailure(proxyEntry.id, err, { branchId: ctx.branchId });
    }
    throw err;
  }

  let parsed = response.data;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    try {
      parsed = JSON.parse(trimmed);
    } catch (parseErr) {
      const err = new Error(`Invalid JSON response from ${url}: ${parseErr.message}`);
      err.statusCode = response.status;
      err.response = { status: response.status, headers: response.headers };
      throw err;
    }
  }

  if (proxyEntry) {
    ctx.proxyManager.reportSuccess(proxyEntry.id);
  }

  return parsed;
};

/**
 * Fetch with custom headers
 * 
 * @param {string} url - URL to fetch
 * @param {Object} headers - Additional headers
 * @returns {Promise<string>} HTML content
 */
const fetchWithHeaders = async (url, headers = {}) => {
  return fetchHtml(url, headers);
};

/**
 * Check if a URL is accessible
 * 
 * @param {string} url - URL to check
 * @returns {Promise<boolean>} True if accessible
 */
const isAccessible = async (url) => {
  try {
    const response = await httpClient.head(url);
    return response.status >= 200 && response.status < 400;
  } catch (error) {
    return false;
  }
};

/**
 * Get the axios instance for custom operations
 * @returns {AxiosInstance} Axios instance
 */
const getClient = () => httpClient;

module.exports = {
  httpClient,
  fetchHtml,
  fetchJson,
  fetchWithHeaders,
  resolveUserAgent,
  isCloudflareResponse,
  isAccessible,
  getClient
};
