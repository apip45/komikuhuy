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

  const options = { ...axiosProxyConfig };
  const hasExplicitUa = Object.keys(extraHeaders).some(k => k.toLowerCase() === 'user-agent');
  if (Object.keys(extraHeaders).length > 0 || (ctx && ctx.userAgent && !hasExplicitUa)) {
    options.headers = {
      ...config.http.headers,
      ...(ctx && ctx.userAgent && !hasExplicitUa ? { 'User-Agent': ctx.userAgent } : {}),
      ...extraHeaders
    };
  }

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
  fetchWithHeaders,
  isAccessible,
  getClient
};
