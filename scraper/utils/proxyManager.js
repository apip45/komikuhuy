/**
 * ===========================================
 * AF-Komik Scraper - Proxy Pool Manager
 * ===========================================
 *
 * Supports Webshare Free direct export format (ip:port:user:pass) as well as
 * standard HTTP/HTTPS/SOCKS4/SOCKS5 proxy URLs. Provides credential masking,
 * 5 branch assignment modes, cooldown/hot-swap, graceful exhaustion signaling,
 * health checking, and Webshare Download URL fetching.
 */

const axios = require('axios');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const ALLOWED_PROXY_MODES = ['off', 'per_branch', 'shared_group', 'single_shared', 'rotate'];
const ALLOWED_PROTOCOLS = ['http', 'https', 'socks4', 'socks5', 'socks5h'];

const PROXY_NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'EAI_AGAIN'
]);

const PROXY_BLOCK_STATUS_CODES = new Set([
  403, 407, 429, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526
]);

/**
 * Error thrown when no healthy proxy remains to serve requests.
 * Triggers graceful halt in multi-branch full scraper instead of leaking VPS IP.
 */
class ProxyExhaustedError extends Error {
  constructor(message = 'All configured proxies are blocked or exhausted', details = {}) {
    super(message);
    this.name = 'ProxyExhaustedError';
    this.code = 'PROXY_EXHAUSTED';
    this.isProxyExhausted = true;
    this.details = details;
  }
}

/**
 * Mask credentials inside a proxy URL so passwords never leak in logs/APIs.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
const maskProxyUrl = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol;
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (parsed.username || parsed.password) {
      return `${proto}//***:***@${hostPort}`;
    }
    return `${proto}//${hostPort}`;
  } catch (e) {
    // Fallback regex masking for malformed strings containing user:pass@
    return trimmed
      .replace(/(\/\/)[^/@]+@/g, '$1***:***@')
      .replace(/^(\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}):.*$/, '$1:***:***');
  }
};

/**
 * Mask token segments inside a Webshare proxy list download URL.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
const maskWebshareDownloadUrl = (rawUrl) => {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  try {
    const parsed = new URL(trimmed);
    parsed.pathname = parsed.pathname.replace(/(\/download\/)[^/]+/i, '$1***');
    if (parsed.search) {
      parsed.search = '?***';
    }
    return parsed.toString();
  } catch (e) {
    return trimmed.replace(/(\/download\/)[^/?#]+/i, '$1***');
  }
};

/**
 * Validate port number integer in range 1..65535.
 *
 * @param {string|number} rawPort
 * @returns {number|null}
 */
const parseValidPort = (rawPort) => {
  const str = String(rawPort || '').trim();
  if (!/^\d+$/.test(str)) return null;
  const port = parseInt(str, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
};

/**
 * Normalize default protocol string.
 *
 * @param {string} rawProto
 * @returns {string}
 */
const normalizeProtocol = (rawProto = 'http') => {
  const proto = String(rawProto || 'http').trim().toLowerCase().replace(/:$/, '');
  return ALLOWED_PROTOCOLS.includes(proto) ? proto : 'http';
};

/**
 * Parse a single proxy line.
 * Supports:
 * - Comments (# ...) and blank lines -> returns null
 * - Standard URLs: http://[user:pass@]host:port, https://, socks4://, socks5://, socks5h://
 * - Webshare direct export: host:port:username:password (password may contain ':')
 * - Bare host:port
 *
 * @param {string} rawLine
 * @param {string} [defaultProtocol='http']
 * @returns {Object|null}
 */
const parseProxyLine = (rawLine, defaultProtocol = 'http') => {
  if (rawLine === null || rawLine === undefined) return null;
  const line = String(rawLine).trim();
  if (!line || line.startsWith('#')) return null;

  const fallbackProto = normalizeProtocol(defaultProtocol);
  let protocol;
  let host;
  let port;
  let username = '';
  let password = '';
  let hasAuth = false;

  if (line.includes('://')) {
    let parsed;
    try {
      parsed = new URL(line);
    } catch (e) {
      throw new Error(`Invalid proxy URL syntax: "${maskProxyUrl(line)}"`);
    }

    protocol = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!ALLOWED_PROTOCOLS.includes(protocol)) {
      throw new Error(`Unsupported proxy protocol "${protocol}". Allowed: ${ALLOWED_PROTOCOLS.join(', ')}`);
    }

    host = parsed.hostname;
    if (!host) {
      throw new Error(`Proxy URL is missing hostname: "${maskProxyUrl(line)}"`);
    }

    port = parseValidPort(parsed.port);
    if (!port) {
      throw new Error(`Proxy URL has missing or invalid port (1-65535): "${maskProxyUrl(line)}"`);
    }

    if (parsed.username || parsed.password) {
      username = decodeURIComponent(parsed.username || '');
      password = decodeURIComponent(parsed.password || '');
      hasAuth = true;
    }
  } else {
    // Check Webshare host:port:user:pass (split on first 3 colons so password can contain ':')
    const firstColon = line.indexOf(':');
    if (firstColon === -1) {
      throw new Error(`Invalid proxy format "${maskProxyUrl(line)}". Expected host:port or host:port:user:pass or protocol://...`);
    }

    const secondColon = line.indexOf(':', firstColon + 1);
    const candidateHost = line.slice(0, firstColon).trim();

    if (secondColon === -1) {
      // Bare host:port
      const candidatePort = parseValidPort(line.slice(firstColon + 1));
      if (!candidateHost || !candidatePort) {
        throw new Error(`Invalid host:port proxy format: "${maskProxyUrl(line)}"`);
      }
      protocol = fallbackProto;
      host = candidateHost;
      port = candidatePort;
    } else {
      const candidatePort = parseValidPort(line.slice(firstColon + 1, secondColon));
      const thirdColon = line.indexOf(':', secondColon + 1);
      if (!candidateHost || !candidatePort || thirdColon === -1) {
        throw new Error(`Invalid Webshare proxy format "${maskProxyUrl(line)}". Expected host:port:username:password`);
      }
      protocol = fallbackProto;
      host = candidateHost;
      port = candidatePort;
      username = line.slice(secondColon + 1, thirdColon);
      password = line.slice(thirdColon + 1);
      if (!username) {
        throw new Error(`Webshare proxy entry is missing username: "${maskProxyUrl(line)}"`);
      }
      hasAuth = true;
    }
  }

  const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const authPrefix = hasAuth
    ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}@`
    : '';
  const url = `${protocol}://${authPrefix}${normalizedHost}:${port}`;
  const maskedUrl = hasAuth
    ? `${protocol}://***:***@${normalizedHost}:${port}`
    : `${protocol}://${normalizedHost}:${port}`;

  return {
    url,
    maskedUrl,
    protocol,
    host,
    port,
    hasAuth
  };
};

/**
 * Parse a multiline string or array of proxy strings/objects into a deduplicated list.
 *
 * @param {string|Array} input
 * @param {string} [defaultProtocol='http']
 * @returns {{ proxies: Array<Object>, invalidLines: Array<{ line: string, error: string }> }}
 */
const parseProxyList = (input, defaultProtocol = 'http') => {
  let rawItems = [];
  if (typeof input === 'string') {
    rawItems = input.split(/\r?\n/);
  } else if (Array.isArray(input)) {
    rawItems = input;
  }

  const seenUrls = new Set();
  const proxies = [];
  const invalidLines = [];

  for (const item of rawItems) {
    let rawLine = '';
    let meta = {};

    if (typeof item === 'string') {
      rawLine = item;
    } else if (item && typeof item === 'object') {
      if (item.enabled === false) continue;
      rawLine = item.url || '';
      meta = {
        id: item.id || null,
        label: item.label || null,
        source: item.source || null
      };
    } else {
      continue;
    }

    try {
      const parsed = parseProxyLine(rawLine, defaultProtocol);
      if (!parsed) continue;
      if (seenUrls.has(parsed.url)) continue;
      seenUrls.add(parsed.url);

      proxies.push({
        ...parsed,
        ...(meta.id ? { id: meta.id } : {}),
        ...(meta.label ? { label: meta.label } : {}),
        ...(meta.source ? { source: meta.source } : {})
      });
    } catch (error) {
      invalidLines.push({
        line: maskProxyUrl(String(rawLine).trim()),
        error: error.message
      });
    }
  }

  return { proxies, invalidLines };
};

/**
 * Build Axios-compatible httpAgent and httpsAgent for a proxy URL.
 *
 * @param {string} proxyUrl
 * @returns {{ httpAgent: Object, httpsAgent: Object }}
 */
const createProxyAgents = (proxyUrl) => {
  const parsed = new URL(proxyUrl);
  const proto = parsed.protocol.replace(/:$/, '').toLowerCase();

  if (proto === 'socks4' || proto === 'socks5' || proto === 'socks5h') {
    const agent = new SocksProxyAgent(proxyUrl);
    return { httpAgent: agent, httpsAgent: agent };
  }

  return {
    httpAgent: new HttpProxyAgent(proxyUrl),
    httpsAgent: new HttpsProxyAgent(proxyUrl)
  };
};

/**
 * Determine whether an error represents a proxy failure, rate limit, or block.
 *
 * @param {Error|Object} error
 * @returns {boolean}
 */
const isProxyOrBlockError = (error) => {
  if (!error) return false;
  if (error.isCloudflare) return true;

  const code = error.code;
  if (code && PROXY_NETWORK_ERROR_CODES.has(code)) {
    return true;
  }

  const status = error.response?.status || error.statusCode || null;
  if (status && PROXY_BLOCK_STATUS_CODES.has(Number(status))) {
    return true;
  }

  return false;
};

/**
 * Extract safe, credential-free error summary for proxy health snapshots.
 *
 * @param {Error|Object|string} error
 * @returns {string}
 */
const formatSafeError = (error) => {
  if (!error) return 'Unknown error';
  const raw = typeof error === 'string' ? error : (error.message || error.code || 'Unknown error');
  return String(raw)
    .replace(/(\/\/)[^/@\s]+@/g, '$1***:***@')
    .slice(0, 200);
};

/**
 * Manages a pool of proxies across multiple concurrent scraper branches.
 */
class ProxyPoolManager {
  constructor({
    mode = 'off',
    proxies = [],
    branchesPerProxy = 2,
    maxConsecutiveFailures = 3,
    cooldownMinutes = 10,
    defaultProtocol = 'http'
  } = {}) {
    const normalizedMode = String(mode || 'off').trim().toLowerCase();
    if (!ALLOWED_PROXY_MODES.includes(normalizedMode)) {
      throw new Error(`Unsupported proxy mode "${mode}". Allowed: ${ALLOWED_PROXY_MODES.join(', ')}`);
    }

    this.mode = normalizedMode;
    this.branchesPerProxy = Math.max(1, parseInt(branchesPerProxy, 10) || 2);
    this.maxConsecutiveFailures = Math.max(1, parseInt(maxConsecutiveFailures, 10) || 3);
    this.cooldownMinutes = Math.max(1, parseInt(cooldownMinutes, 10) || 10);
    this.defaultProtocol = normalizeProtocol(defaultProtocol);

    const { proxies: parsedProxies } = parseProxyList(proxies, this.defaultProtocol);
    this.entries = parsedProxies.map((p, idx) => ({
      id: p.id || `proxy-${idx + 1}`,
      url: p.url,
      maskedUrl: p.maskedUrl,
      protocol: p.protocol,
      host: p.host,
      port: p.port,
      label: p.label || null,
      status: 'healthy', // 'healthy' | 'cooldown' | 'dead'
      consecutiveFailures: 0,
      totalSuccess: 0,
      totalFailures: 0,
      cooldownUntil: null,
      lastError: null,
      assignedBranches: new Set()
    }));

    this.entryById = new Map(this.entries.map(e => [e.id, e]));
    this.agentCache = new Map();
    this.branchAssignments = new Map(); // branchId -> entryId (per_branch)
    this.groupAssignments = new Map();  // groupIdx -> entryId (shared_group)
    this.primaryEntryId = null;         // single_shared
    this.rotateCursor = 0;              // rotate
  }

  /**
   * Validate that the pool has enough proxies for the chosen mode and branch count.
   *
   * @param {number} branchCount
   * @returns {boolean}
   */
  validateForBranches(branchCount = 1) {
    const count = Math.max(1, parseInt(branchCount, 10) || 1);
    if (this.mode === 'off') return true;

    if (this.entries.length === 0) {
      throw new Error(`Proxy mode "${this.mode}" requires at least 1 configured proxy.`);
    }

    if (this.mode === 'per_branch' && this.entries.length < count) {
      throw new Error(
        `Proxy mode "per_branch" requires at least ${count} proxies for ${count} branches, but only ${this.entries.length} configured.`
      );
    }

    if (this.mode === 'shared_group') {
      const requiredGroups = Math.ceil(count / this.branchesPerProxy);
      if (this.entries.length < requiredGroups) {
        throw new Error(
          `Proxy mode "shared_group" (${this.branchesPerProxy} branches/proxy) requires at least ${requiredGroups} proxies for ${count} branches, but only ${this.entries.length} configured.`
        );
      }
    }

    return true;
  }

  _reviveExpiredCooldowns() {
    const now = Date.now();
    for (const entry of this.entries) {
      if (entry.status === 'cooldown' && entry.cooldownUntil && entry.cooldownUntil <= now) {
        entry.status = 'healthy';
        entry.consecutiveFailures = 0;
        entry.cooldownUntil = null;
      }
    }
  }

  _getHealthyEntries() {
    this._reviveExpiredCooldowns();
    return this.entries.filter(e => e.status === 'healthy');
  }

  _detachEntry(entry) {
    if (!entry) return;
    entry.assignedBranches.clear();

    for (const [branchId, assignedId] of this.branchAssignments.entries()) {
      if (assignedId === entry.id) {
        this.branchAssignments.delete(branchId);
      }
    }

    for (const [groupIdx, assignedId] of this.groupAssignments.entries()) {
      if (assignedId === entry.id) {
        this.groupAssignments.delete(groupIdx);
      }
    }

    if (this.primaryEntryId === entry.id) {
      this.primaryEntryId = null;
    }
  }

  _getAgents(entry) {
    if (!this.agentCache.has(entry.id)) {
      this.agentCache.set(entry.id, createProxyAgents(entry.url));
    }
    return this.agentCache.get(entry.id);
  }

  /**
   * Acquire a healthy proxy entry for the given branch according to assignment mode.
   * Throws ProxyExhaustedError if no healthy proxy can fulfill the branch.
   *
   * @param {number|string} [branchId=1]
   * @returns {Object|null}
   */
  acquireProxy(branchId = 1) {
    if (this.mode === 'off') return null;

    this._reviveExpiredCooldowns();
    const numericBranch = Math.max(1, parseInt(branchId, 10) || 1);
    const branchKey = String(branchId);

    if (this.mode === 'per_branch') {
      const existingId = this.branchAssignments.get(branchKey);
      if (existingId) {
        const existing = this.entryById.get(existingId);
        if (existing && existing.status === 'healthy') {
          return existing;
        }
        if (existing) this._detachEntry(existing);
      }

      const candidate = this.entries.find(e => e.status === 'healthy' && e.assignedBranches.size === 0);
      if (!candidate) {
        throw new ProxyExhaustedError(
          `No unused healthy proxy available for branch ${branchKey} (mode: per_branch)`,
          this.getSnapshot()
        );
      }
      candidate.assignedBranches.add(branchKey);
      this.branchAssignments.set(branchKey, candidate.id);
      return candidate;
    }

    if (this.mode === 'shared_group') {
      const groupIdx = Math.floor((numericBranch - 1) / this.branchesPerProxy);
      const existingId = this.groupAssignments.get(groupIdx);
      if (existingId) {
        const existing = this.entryById.get(existingId);
        if (existing && existing.status === 'healthy') {
          existing.assignedBranches.add(branchKey);
          return existing;
        }
        if (existing) this._detachEntry(existing);
      }

      const assignedIds = new Set(this.groupAssignments.values());
      const candidate = this.entries.find(e => e.status === 'healthy' && !assignedIds.has(e.id));
      if (!candidate) {
        throw new ProxyExhaustedError(
          `No healthy proxy available for branch group ${groupIdx + 1} (mode: shared_group)`,
          this.getSnapshot()
        );
      }
      candidate.assignedBranches.add(branchKey);
      this.groupAssignments.set(groupIdx, candidate.id);
      return candidate;
    }

    if (this.mode === 'single_shared') {
      if (this.primaryEntryId) {
        const primary = this.entryById.get(this.primaryEntryId);
        if (primary && primary.status === 'healthy') {
          primary.assignedBranches.add(branchKey);
          return primary;
        }
        if (primary) this._detachEntry(primary);
      }

      const candidate = this.entries.find(e => e.status === 'healthy');
      if (!candidate) {
        throw new ProxyExhaustedError(
          'No healthy proxy remaining (mode: single_shared)',
          this.getSnapshot()
        );
      }
      this.primaryEntryId = candidate.id;
      candidate.assignedBranches.add(branchKey);
      return candidate;
    }

    // 'rotate' mode: round-robin across healthy entries
    const healthy = this.entries.filter(e => e.status === 'healthy');
    if (healthy.length === 0) {
      throw new ProxyExhaustedError(
        'No healthy proxy remaining (mode: rotate)',
        this.getSnapshot()
      );
    }
    const chosen = healthy[this.rotateCursor % healthy.length];
    this.rotateCursor = (this.rotateCursor + 1) % healthy.length;
    chosen.assignedBranches.add(branchKey);
    return chosen;
  }

  /**
   * Build Axios proxy agent config for a branch.
   *
   * @param {number|string} [branchId=1]
   * @returns {{ proxyEntry: Object|null, axiosConfig: Object }}
   */
  getAxiosConfigForBranch(branchId = 1) {
    const proxyEntry = this.acquireProxy(branchId);
    if (!proxyEntry) {
      return { proxyEntry: null, axiosConfig: {} };
    }
    const agents = this._getAgents(proxyEntry);
    return {
      proxyEntry,
      axiosConfig: {
        proxy: false,
        httpAgent: agents.httpAgent,
        httpsAgent: agents.httpsAgent
      }
    };
  }

  /**
   * Record a successful request through the given proxy entry.
   *
   * @param {string} proxyId
   */
  reportSuccess(proxyId) {
    const entry = this.entryById.get(proxyId);
    if (!entry) return;
    entry.consecutiveFailures = 0;
    entry.totalSuccess += 1;
    if (entry.status !== 'dead') {
      entry.status = 'healthy';
      entry.cooldownUntil = null;
    }
  }

  /**
   * Record a failed request for a proxy entry and hot-swap/cooldown when needed.
   *
   * @param {string} proxyId
   * @param {Error|Object} error
   * @param {Object} [opts={}]
   * @param {number|string|null} [opts.branchId=null]
   * @param {boolean} [opts.forceRotate=false]
   * @returns {{ rotated: boolean, entryStatus: string, exhausted: boolean }}
   */
  reportFailure(proxyId, error, { branchId = null, forceRotate = false } = {}) {
    const entry = this.entryById.get(proxyId);
    if (!entry) {
      return { rotated: false, entryStatus: 'unknown', exhausted: this.isExhausted(branchId) };
    }

    entry.consecutiveFailures += 1;
    entry.totalFailures += 1;
    entry.lastError = formatSafeError(error);

    const statusCode = Number(error?.response?.status || error?.statusCode || 0);
    let rotated = false;

    if (statusCode === 407) {
      entry.status = 'dead';
      entry.cooldownUntil = null;
      this._detachEntry(entry);
      rotated = true;
    } else if (forceRotate || entry.consecutiveFailures >= this.maxConsecutiveFailures) {
      entry.status = 'cooldown';
      entry.cooldownUntil = Date.now() + (this.cooldownMinutes * 60 * 1000);
      this._detachEntry(entry);
      rotated = true;
    }

    return {
      rotated,
      entryStatus: entry.status,
      exhausted: this.isExhausted(branchId)
    };
  }

  /**
   * Check whether the pool cannot serve requests (either globally or for a specific branch).
   *
   * @param {number|string|null} [branchId=null]
   * @returns {boolean}
   */
  isExhausted(branchId = null) {
    if (this.mode === 'off') return false;

    const healthy = this._getHealthyEntries();
    if (healthy.length === 0) return true;

    if (branchId === null || branchId === undefined) {
      return false;
    }

    const branchKey = String(branchId);
    const numericBranch = Math.max(1, parseInt(branchId, 10) || 1);

    if (this.mode === 'per_branch') {
      const existingId = this.branchAssignments.get(branchKey);
      if (existingId && this.entryById.get(existingId)?.status === 'healthy') {
        return false;
      }
      return !healthy.some(e => e.assignedBranches.size === 0);
    }

    if (this.mode === 'shared_group') {
      const groupIdx = Math.floor((numericBranch - 1) / this.branchesPerProxy);
      const existingId = this.groupAssignments.get(groupIdx);
      if (existingId && this.entryById.get(existingId)?.status === 'healthy') {
        return false;
      }
      const assignedIds = new Set(this.groupAssignments.values());
      return !healthy.some(e => !assignedIds.has(e.id));
    }

    return false;
  }

  /**
   * Return credential-safe snapshot of pool health for progress files, logs, and APIs.
   *
   * @returns {Object}
   */
  getSnapshot() {
    this._reviveExpiredCooldowns();
    let healthy = 0;
    let cooldown = 0;
    let dead = 0;

    const proxies = this.entries.map((entry) => {
      if (entry.status === 'healthy') healthy++;
      else if (entry.status === 'cooldown') cooldown++;
      else if (entry.status === 'dead') dead++;

      return {
        id: entry.id,
        maskedUrl: entry.maskedUrl,
        protocol: entry.protocol,
        host: entry.host,
        port: entry.port,
        label: entry.label,
        status: entry.status,
        consecutiveFailures: entry.consecutiveFailures,
        totalSuccess: entry.totalSuccess,
        totalFailures: entry.totalFailures,
        cooldownUntil: entry.cooldownUntil,
        lastError: entry.lastError,
        assignedBranches: [...entry.assignedBranches]
      };
    });

    return {
      mode: this.mode,
      branchesPerProxy: this.branchesPerProxy,
      total: this.entries.length,
      healthy,
      cooldown,
      dead,
      proxies
    };
  }
}

/**
 * Test connectivity and latency of a single proxy against a target URL.
 *
 * @param {string} proxyUrl
 * @param {Object} [opts={}]
 * @param {string} [opts.testUrl='https://api.shinigami.io/v1/manga/list?offset=0&limit=1']
 * @param {number} [opts.timeoutMs=10000]
 * @param {Object} [opts.headers={}]
 * @param {string} [opts.defaultProtocol='http']
 * @param {Object} [opts.axiosClient=axios]
 * @returns {Promise<Object>}
 */
const testProxy = async (proxyUrl, {
  testUrl = 'https://api.shinigami.io/v1/manga/list?offset=0&limit=1',
  timeoutMs = 10000,
  headers = {},
  defaultProtocol = 'http',
  axiosClient = axios
} = {}) => {
  const parsed = parseProxyLine(proxyUrl, defaultProtocol);
  if (!parsed) {
    throw new Error('Proxy URL is empty');
  }

  const agents = createProxyAgents(parsed.url);
  const startedAt = Date.now();

  try {
    const response = await axiosClient.get(testUrl, {
      proxy: false,
      httpAgent: agents.httpAgent,
      httpsAgent: agents.httpsAgent,
      timeout: timeoutMs,
      validateStatus: () => true,
      headers
    });

    const latencyMs = Date.now() - startedAt;
    const statusCode = response.status;

    if (statusCode >= 200 && statusCode < 400) {
      return {
        url: parsed.url,
        maskedUrl: parsed.maskedUrl,
        ok: true,
        statusCode,
        latencyMs,
        status: 'ok',
        error: null
      };
    }

    if ([403, 429, 503, 520, 521, 522, 523, 524, 525, 526].includes(statusCode)) {
      return {
        url: parsed.url,
        maskedUrl: parsed.maskedUrl,
        ok: false,
        statusCode,
        latencyMs,
        status: 'blocked',
        error: `HTTP ${statusCode}`
      };
    }

    return {
      url: parsed.url,
      maskedUrl: parsed.maskedUrl,
      ok: false,
      statusCode,
      latencyMs,
      status: 'dead',
      error: `HTTP ${statusCode}`
    };
  } catch (error) {
    return {
      url: parsed.url,
      maskedUrl: parsed.maskedUrl,
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      status: 'dead',
      error: formatSafeError(error)
    };
  }
};

/**
 * Fetch and parse a proxy list from a Webshare Download URL (HTTPS webshare.io only).
 *
 * @param {string} downloadUrl
 * @param {Object} [opts={}]
 * @param {string} [opts.defaultProtocol='http']
 * @param {number} [opts.timeoutMs=15000]
 * @param {Object} [opts.axiosClient=axios]
 * @returns {Promise<{ proxies: Array<Object>, invalidLines: Array<Object>, total: number }>}
 */
const fetchWebshareProxyList = async (downloadUrl, {
  defaultProtocol = 'http',
  timeoutMs = 15000,
  axiosClient = axios
} = {}) => {
  if (!downloadUrl || typeof downloadUrl !== 'string') {
    throw new Error('Webshare Download URL is required.');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(downloadUrl.trim());
  } catch (e) {
    throw new Error('Invalid Webshare Download URL.');
  }

  if (parsedUrl.protocol !== 'https:') {
    throw new Error('Webshare Download URL must use HTTPS.');
  }

  const host = parsedUrl.hostname.toLowerCase();
  if (host !== 'webshare.io' && !host.endsWith('.webshare.io')) {
    throw new Error('Webshare Download URL must belong to webshare.io.');
  }

  const response = await axiosClient.get(parsedUrl.toString(), {
    timeout: timeoutMs,
    responseType: 'text',
    validateStatus: (status) => status < 500
  });

  if (response.status >= 400) {
    throw new Error(`Webshare returned HTTP ${response.status} for ${maskWebshareDownloadUrl(downloadUrl)}`);
  }

  const { proxies, invalidLines } = parseProxyList(String(response.data || ''), defaultProtocol);
  return {
    proxies,
    invalidLines,
    total: proxies.length
  };
};

module.exports = {
  ALLOWED_PROXY_MODES,
  ALLOWED_PROTOCOLS,
  ProxyExhaustedError,
  maskProxyUrl,
  maskWebshareDownloadUrl,
  parseProxyLine,
  parseProxyList,
  createProxyAgents,
  isProxyOrBlockError,
  ProxyPoolManager,
  testProxy,
  fetchWebshareProxyList
};
