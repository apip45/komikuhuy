/**
 * ===========================================
 * AF-Komik V2 - Scraper Proxy Service
 * ===========================================
 *
 * Manages Webshare Free / standard proxy pool settings stored in MongoDB,
 * credential masking, health checks, Webshare Download URL syncing,
 * SCRAPER_MAX_BRANCHES enforcement, and secure runtime proxy file generation.
 *
 * Self-contained inside Express runtime (never imports from scraper/).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { HttpProxyAgent } = require('http-proxy-agent');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const ScraperProxyConfig = require('../models/mongo/ScraperProxyConfig');
const logger = require('../utils/smartLogger');

const ALLOWED_PROXY_MODES = ['off', 'per_branch', 'shared_group', 'single_shared', 'rotate'];
const ALLOWED_PROTOCOLS = ['http', 'https', 'socks4', 'socks5', 'socks5h'];
const RUNTIME_PROXY_FILE = path.join(__dirname, '../scraper/.runtime-proxies.json');
const BLOCK_STATUS_CODES = new Set([403, 429, 503, 520, 521, 522, 523, 524, 525, 526]);

function getBranchLimits() {
  const rawMax = parseInt(process.env.SCRAPER_MAX_BRANCHES, 10);
  const maxBranches = (Number.isInteger(rawMax) && rawMax >= 1) ? rawMax : 5;

  const rawDef = parseInt(process.env.SCRAPER_DEFAULT_BRANCHES, 10);
  const baseDef = (Number.isInteger(rawDef) && rawDef >= 1) ? rawDef : 2;
  const defaultBranches = Math.max(1, Math.min(maxBranches, baseDef));

  return { maxBranches, defaultBranches };
}

function validateBranchCount(rawBranches) {
  const { maxBranches } = getBranchLimits();
  const str = String(rawBranches ?? '').trim();
  const parsed = parseInt(str, 10);
  if (!Number.isInteger(parsed) || Number.isNaN(parsed) || str !== String(parsed)) {
    throw new Error(`Jumlah cabang "${rawBranches}" tidak valid. Harus angka 1–${maxBranches} (SCRAPER_MAX_BRANCHES=${maxBranches}).`);
  }
  if (parsed < 1 || parsed > maxBranches) {
    throw new Error(`Jumlah cabang ${parsed} melebihi batas. Diizinkan: 1–${maxBranches} (SCRAPER_MAX_BRANCHES=${maxBranches} di .env).`);
  }
  return parsed;
}

function maskProxyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (parsed.username || parsed.password) {
      return `${parsed.protocol}//***:***@${hostPort}`;
    }
    return `${parsed.protocol}//${hostPort}`;
  } catch (e) {
    return trimmed
      .replace(/(\/\/)[^/@]+@/g, '$1***:***@')
      .replace(/^(\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}):.*$/, '$1:***:***');
  }
}

function maskWebshareDownloadUrl(rawUrl) {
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
}

function normalizeProtocol(rawProto = 'http') {
  const proto = String(rawProto || 'http').trim().toLowerCase().replace(/:$/, '');
  return ALLOWED_PROTOCOLS.includes(proto) ? proto : 'http';
}

function parseValidPort(rawPort) {
  const str = String(rawPort || '').trim();
  if (!/^\d+$/.test(str)) return null;
  const port = parseInt(str, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function formatSafeError(error) {
  if (!error) return 'Unknown error';
  const raw = typeof error === 'string' ? error : (error.message || error.code || 'Unknown error');
  return String(raw)
    .replace(/(\/\/)[^/@\s]+@/g, '$1***:***@')
    .slice(0, 200);
}

function toBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === '1' || value === 'on') return true;
  if (value === 'false' || value === '0' || value === 'off') return false;
  return fallback;
}

function generateProxyId() {
  return 'px_' + crypto.randomBytes(6).toString('hex');
}

function parseProxyLine(rawLine, defaultProtocol = 'http') {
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
    const firstColon = line.indexOf(':');
    if (firstColon === -1) {
      throw new Error(`Invalid proxy format "${maskProxyUrl(line)}". Expected ip:port:user:pass or protocol://...`);
    }

    const secondColon = line.indexOf(':', firstColon + 1);
    const candidateHost = line.slice(0, firstColon).trim();

    if (secondColon === -1) {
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
        throw new Error(`Invalid Webshare proxy format "${maskProxyUrl(line)}". Expected ip:port:username:password`);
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
}

function parseProxyList(input, defaultProtocol = 'http', source = 'manual') {
  const rawItems = typeof input === 'string'
    ? input.split(/\r?\n/)
    : (Array.isArray(input) ? input : []);

  const seenUrls = new Set();
  const proxies = [];
  const invalidLines = [];

  for (const item of rawItems) {
    const rawLine = typeof item === 'string' ? item : (item && item.url ? item.url : '');
    try {
      const parsed = parseProxyLine(rawLine, defaultProtocol);
      if (!parsed) continue;
      if (seenUrls.has(parsed.url)) continue;
      seenUrls.add(parsed.url);

      proxies.push({
        id: generateProxyId(),
        url: parsed.url,
        maskedUrl: parsed.maskedUrl,
        protocol: parsed.protocol,
        host: parsed.host,
        port: parsed.port,
        hasAuth: parsed.hasAuth,
        source: source === 'webshare' ? 'webshare' : 'manual',
        enabled: true,
        lastStatus: 'untested',
        latencyMs: null,
        lastCheckedAt: null,
        lastError: null
      });
    } catch (error) {
      invalidLines.push({
        line: maskProxyUrl(String(rawLine).trim()),
        error: error.message
      });
    }
  }

  return { proxies, invalidLines };
}

function validateWebshareDownloadUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Webshare Download URL wajib diisi.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (e) {
    throw new Error('Format Webshare Download URL tidak valid.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Webshare Download URL harus menggunakan HTTPS.');
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== 'webshare.io' && !host.endsWith('.webshare.io')) {
    throw new Error('Webshare Download URL harus berasal dari domain webshare.io.');
  }

  return parsed.toString();
}

function createProxyAgents(proxyUrl) {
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
}

function toSafeConfig(doc) {
  const plain = doc
    ? (typeof doc.toObject === 'function' ? doc.toObject() : doc)
    : {};

  const rawProxies = Array.isArray(plain.proxies) ? plain.proxies : [];
  let enabledCount = 0;
  let healthyCount = 0;
  let blockedCount = 0;
  let deadCount = 0;
  let untestedCount = 0;

  const safeProxies = rawProxies.map((p) => {
    if (p.enabled !== false) enabledCount++;
    if (p.lastStatus === 'ok') healthyCount++;
    else if (p.lastStatus === 'blocked') blockedCount++;
    else if (p.lastStatus === 'dead') deadCount++;
    else untestedCount++;

    return {
      id: p.id,
      maskedUrl: p.maskedUrl || maskProxyUrl(p.url),
      protocol: p.protocol || 'http',
      host: p.host,
      port: p.port,
      hasAuth: Boolean(p.hasAuth),
      source: p.source || 'manual',
      enabled: p.enabled !== false,
      lastStatus: p.lastStatus || 'untested',
      latencyMs: p.latencyMs !== undefined ? p.latencyMs : null,
      lastCheckedAt: p.lastCheckedAt || null,
      lastError: p.lastError || null
    };
  });

  const webshareUrl = String(plain.webshareDownloadUrl || '');

  return {
    enabled: Boolean(plain.enabled),
    assignmentMode: plain.assignmentMode || 'off',
    branchesPerProxy: plain.branchesPerProxy || 2,
    defaultProtocol: plain.defaultProtocol || 'http',
    hasWebshareDownloadUrl: Boolean(webshareUrl),
    maskedWebshareDownloadUrl: webshareUrl ? maskWebshareDownloadUrl(webshareUrl) : '',
    maxConsecutiveFailures: plain.maxConsecutiveFailures || 3,
    cooldownMinutes: plain.cooldownMinutes || 10,
    proxies: safeProxies,
    summary: {
      total: safeProxies.length,
      enabledCount,
      healthyCount,
      blockedCount,
      deadCount,
      untestedCount
    },
    branchLimits: getBranchLimits()
  };
}

function mergeProxyLists(existingList, incomingList, replaceProxies) {
  const existingByUrl = new Map((existingList || []).map(p => [p.url, p]));

  if (replaceProxies) {
    return incomingList.map((item) => {
      const prev = existingByUrl.get(item.url);
      if (!prev) return item;
      return {
        ...item,
        id: prev.id || item.id,
        enabled: prev.enabled !== false,
        lastStatus: prev.lastStatus || 'untested',
        latencyMs: prev.latencyMs !== undefined ? prev.latencyMs : null,
        lastCheckedAt: prev.lastCheckedAt || null,
        lastError: prev.lastError || null
      };
    });
  }

  const merged = [...(existingList || [])];
  for (const item of incomingList) {
    if (!existingByUrl.has(item.url)) {
      existingByUrl.set(item.url, item);
      merged.push(item);
    }
  }
  return merged;
}

function clampInt(raw, fallback, min, max, label) {
  const val = (raw === undefined || raw === null || raw === '') ? fallback : parseInt(raw, 10);
  if (!Number.isInteger(val) || val < min || val > max) {
    throw new Error(`${label} harus berupa angka bulat antara ${min} dan ${max}.`);
  }
  return val;
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await workerFn(items[idx], idx);
    }
  });

  await Promise.all(workers);
  return results;
}

const scraperProxyService = {
  ALLOWED_PROXY_MODES,
  ALLOWED_PROTOCOLS,
  RUNTIME_PROXY_FILE,
  getBranchLimits,
  validateBranchCount,
  maskProxyUrl,
  maskWebshareDownloadUrl,
  parseProxyLine,
  parseProxyList,
  validateWebshareDownloadUrl,
  createProxyAgents,
  toSafeConfig,

  async getConfig() {
    const doc = await ScraperProxyConfig.getOrCreateDefault();
    return toSafeConfig(doc);
  },

  async updateConfig(payload = {}, { adminId = null, ip = null } = {}) {
    const existingDoc = await ScraperProxyConfig.getOrCreateDefault();
    const existing = typeof existingDoc.toObject === 'function' ? existingDoc.toObject() : existingDoc;
    const { maxBranches } = getBranchLimits();

    const enabled = payload.enabled !== undefined
      ? toBoolean(payload.enabled, Boolean(existing.enabled))
      : Boolean(existing.enabled);

    const rawMode = payload.assignmentMode !== undefined
      ? String(payload.assignmentMode || 'off').trim().toLowerCase()
      : (existing.assignmentMode || 'off');
    if (!ALLOWED_PROXY_MODES.includes(rawMode)) {
      throw new Error(`Mode proxy "${rawMode}" tidak valid. Pilihan: ${ALLOWED_PROXY_MODES.join(', ')}`);
    }

    const rawProto = payload.defaultProtocol !== undefined
      ? String(payload.defaultProtocol || 'http').trim().toLowerCase()
      : (existing.defaultProtocol || 'http');
    if (!ALLOWED_PROTOCOLS.includes(rawProto)) {
      throw new Error(`Protokol "${rawProto}" tidak valid. Pilihan: ${ALLOWED_PROTOCOLS.join(', ')}`);
    }

    const branchesPerProxy = clampInt(
      payload.branchesPerProxy,
      existing.branchesPerProxy || 2,
      1,
      maxBranches,
      'Cabang per Proxy'
    );
    const maxConsecutiveFailures = clampInt(
      payload.maxConsecutiveFailures,
      existing.maxConsecutiveFailures || 3,
      1,
      20,
      'Batas gagal berturut-turut'
    );
    const cooldownMinutes = clampInt(
      payload.cooldownMinutes,
      existing.cooldownMinutes || 10,
      1,
      180,
      'Durasi cooldown'
    );

    let webshareDownloadUrl = existing.webshareDownloadUrl || '';
    if (payload.clearWebshareUrl === true || payload.clearWebshareUrl === 'true') {
      webshareDownloadUrl = '';
    } else if (typeof payload.webshareDownloadUrl === 'string') {
      const candidate = payload.webshareDownloadUrl.trim();
      if (candidate && !candidate.includes('***')) {
        webshareDownloadUrl = validateWebshareDownloadUrl(candidate);
      }
    }

    let nextProxies = Array.isArray(existing.proxies) ? [...existing.proxies] : [];
    let invalidLines = [];

    if (payload.clearAllProxies === true || payload.clearAllProxies === 'true') {
      nextProxies = [];
    }

    if (payload.removeDeadProxies === true || payload.removeDeadProxies === 'true') {
      nextProxies = nextProxies.filter(p => p.lastStatus !== 'dead');
    }

    if (Array.isArray(payload.removeProxyIds) && payload.removeProxyIds.length > 0) {
      const removeSet = new Set(payload.removeProxyIds.map(String));
      nextProxies = nextProxies.filter(p => !removeSet.has(String(p.id)));
    }

    if (typeof payload.proxiesText === 'string' && payload.proxiesText.trim().length > 0) {
      const parsed = parseProxyList(payload.proxiesText, rawProto, 'manual');
      invalidLines = parsed.invalidLines;

      if (parsed.proxies.length === 0 && parsed.invalidLines.length > 0) {
        throw new Error(`Format proxy tidak valid: ${parsed.invalidLines[0].error}`);
      }

      const replace = toBoolean(payload.replaceProxies, false);
      nextProxies = mergeProxyLists(nextProxies, parsed.proxies, replace);
    }

    const updated = await ScraperProxyConfig.findOneAndUpdate(
      { key: ScraperProxyConfig.DEFAULT_KEY },
      {
        $set: {
          enabled,
          assignmentMode: rawMode,
          branchesPerProxy,
          defaultProtocol: rawProto,
          webshareDownloadUrl,
          maxConsecutiveFailures,
          cooldownMinutes,
          proxies: nextProxies,
          updatedBy: adminId || null
        }
      },
      { new: true, upsert: true }
    );

    logger.audit('admin.scraper_proxy_updated', {
      adminId: adminId ? String(adminId) : null,
      ip: ip || null,
      enabled,
      assignmentMode: rawMode,
      branchesPerProxy,
      totalProxies: nextProxies.length,
      invalidCount: invalidLines.length
    });

    return {
      config: toSafeConfig(updated),
      invalidLines
    };
  },

  async syncFromWebshare({
    downloadUrl = '',
    defaultProtocol = null,
    replaceProxies = true,
    adminId = null,
    ip = null
  } = {}, { axiosClient = axios } = {}) {
    const existingDoc = await ScraperProxyConfig.getOrCreateDefault();
    const existing = typeof existingDoc.toObject === 'function' ? existingDoc.toObject() : existingDoc;

    const proto = normalizeProtocol(defaultProtocol || existing.defaultProtocol || 'http');
    const candidateUrl = (typeof downloadUrl === 'string' && downloadUrl.trim() && !downloadUrl.includes('***'))
      ? downloadUrl.trim()
      : (existing.webshareDownloadUrl || '');

    const safeUrl = validateWebshareDownloadUrl(candidateUrl);

    const response = await axiosClient.get(safeUrl, {
      timeout: 15000,
      responseType: 'text',
      validateStatus: (status) => status < 500
    });

    if (response.status >= 400) {
      throw new Error(`Webshare mengembalikan HTTP ${response.status} untuk ${maskWebshareDownloadUrl(safeUrl)}`);
    }

    const parsed = parseProxyList(String(response.data || ''), proto, 'webshare');
    if (parsed.proxies.length === 0) {
      throw new Error('Tidak ada proxy valid yang ditemukan dari Webshare Download URL.');
    }

    const nextProxies = mergeProxyLists(
      Array.isArray(existing.proxies) ? existing.proxies : [],
      parsed.proxies,
      toBoolean(replaceProxies, true)
    );

    const updated = await ScraperProxyConfig.findOneAndUpdate(
      { key: ScraperProxyConfig.DEFAULT_KEY },
      {
        $set: {
          defaultProtocol: proto,
          webshareDownloadUrl: safeUrl,
          proxies: nextProxies,
          updatedBy: adminId || null
        }
      },
      { new: true, upsert: true }
    );

    logger.audit('admin.scraper_proxy_synced', {
      adminId: adminId ? String(adminId) : null,
      ip: ip || null,
      syncedCount: parsed.proxies.length,
      invalidCount: parsed.invalidLines.length,
      maskedUrl: maskWebshareDownloadUrl(safeUrl)
    });

    return {
      config: toSafeConfig(updated),
      syncedCount: parsed.proxies.length,
      invalidLines: parsed.invalidLines
    };
  },

  async testAllProxies({
    source = 'shinigami',
    timeoutMs = 10000,
    testUrl = null,
    adminId = null,
    ip = null
  } = {}, { axiosClient = axios } = {}) {
    const existingDoc = await ScraperProxyConfig.getOrCreateDefault();
    const existing = typeof existingDoc.toObject === 'function' ? existingDoc.toObject() : existingDoc;
    const proxies = Array.isArray(existing.proxies) ? existing.proxies : [];

    if (proxies.length === 0) {
      return { config: toSafeConfig(existingDoc), results: [] };
    }

    const komikuBaseUrl = (process.env.KOMIKU_BASE_URL || 'https://komiku.to').replace(/\/+$/, '');
    const shinigamiBaseUrl = (process.env.SHINIGAMI_BASE_URL || 'https://s2.shinigami.mx').replace(/\/+$/, '');
    const userAgent = (process.env.SCRAPER_USER_AGENT || '').trim()
      || 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36';

    const targetUrl = testUrl || (
      source === 'komiku'
        ? `${komikuBaseUrl}/api/comics?view=list&page=1`
        : `${(process.env.SHINIGAMI_API_URL || 'https://api.shinigami.io/v1').replace(/\/+$/, '')}/manga/list?offset=0&limit=1`
    );

    const reqHeaders = source === 'komiku'
      ? {
          'User-Agent': userAgent,
          'Accept': 'application/json, text/plain, */*',
          'Origin': komikuBaseUrl,
          'Referer': komikuBaseUrl
        }
      : {
          'User-Agent': userAgent,
          'Accept': 'application/json, text/plain, */*',
          'Origin': shinigamiBaseUrl,
          'Referer': `${shinigamiBaseUrl}/`
        };

    const testedAt = new Date();
    let okCount = 0;
    let blockedCount = 0;
    let deadCount = 0;

    const results = await runWithConcurrency(proxies, 5, async (entry) => {
      const startedAt = Date.now();
      let status = 'dead';
      let statusCode = null;
      let errMsg = null;

      try {
        const agents = createProxyAgents(entry.url);
        const res = await axiosClient.get(targetUrl, {
          proxy: false,
          httpAgent: agents.httpAgent,
          httpsAgent: agents.httpsAgent,
          timeout: timeoutMs,
          validateStatus: () => true,
          headers: reqHeaders
        });

        statusCode = res.status;
        if (statusCode >= 200 && statusCode < 400) {
          status = 'ok';
          okCount++;
        } else if (BLOCK_STATUS_CODES.has(statusCode)) {
          status = 'blocked';
          errMsg = `HTTP ${statusCode}`;
          blockedCount++;
        } else {
          status = 'dead';
          errMsg = `HTTP ${statusCode}`;
          deadCount++;
        }
      } catch (err) {
        status = 'dead';
        errMsg = formatSafeError(err);
        deadCount++;
      }

      const latencyMs = Date.now() - startedAt;
      entry.lastStatus = status;
      entry.latencyMs = latencyMs;
      entry.lastCheckedAt = testedAt;
      entry.lastError = errMsg;

      return {
        id: entry.id,
        maskedUrl: entry.maskedUrl || maskProxyUrl(entry.url),
        status,
        statusCode,
        latencyMs,
        error: errMsg
      };
    });

    const updated = await ScraperProxyConfig.findOneAndUpdate(
      { key: ScraperProxyConfig.DEFAULT_KEY },
      { $set: { proxies, updatedBy: adminId || null } },
      { new: true }
    );

    logger.audit('admin.scraper_proxy_tested', {
      adminId: adminId ? String(adminId) : null,
      ip: ip || null,
      source,
      total: results.length,
      okCount,
      blockedCount,
      deadCount
    });

    return {
      config: toSafeConfig(updated || existingDoc),
      results
    };
  },

  async prepareRuntimeProxyFile({
    branches = 2,
    proxyModeOverride = null,
    branchesPerProxyOverride = null,
    filePath = null
  } = {}) {
    const doc = await ScraperProxyConfig.getOrCreateDefault();
    const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;

    const overrideMode = proxyModeOverride ? String(proxyModeOverride).trim().toLowerCase() : null;
    if (overrideMode === 'off' || (!plain.enabled && !overrideMode)) {
      return { enabled: false, mode: 'off', branchesPerProxy: plain.branchesPerProxy || 2, filePath: null, proxyCount: 0 };
    }

    const mode = overrideMode || (plain.assignmentMode && plain.assignmentMode !== 'off' ? plain.assignmentMode : 'per_branch');
    if (!ALLOWED_PROXY_MODES.includes(mode)) {
      throw new Error(`Mode proxy "${mode}" tidak valid.`);
    }
    if (mode === 'off') {
      return { enabled: false, mode: 'off', branchesPerProxy: plain.branchesPerProxy || 2, filePath: null, proxyCount: 0 };
    }

    const enabledProxies = (Array.isArray(plain.proxies) ? plain.proxies : []).filter(p => p.enabled !== false);
    const bpp = Math.max(1, parseInt(branchesPerProxyOverride ?? plain.branchesPerProxy, 10) || 2);

    if (enabledProxies.length === 0) {
      throw new Error('Proxy aktif tetapi daftar proxy masih kosong. Tambahkan proxy Webshare atau matikan proxy terlebih dahulu.');
    }

    if (mode === 'per_branch' && enabledProxies.length < branches) {
      throw new Error(`Mode "1 Cabang = 1 Proxy" membutuhkan minimal ${branches} proxy aktif (tersedia ${enabledProxies.length}).`);
    }

    if (mode === 'shared_group') {
      const required = Math.ceil(branches / bpp);
      if (enabledProxies.length < required) {
        throw new Error(`Mode "Grup Cabang" (${bpp} cabang/proxy) membutuhkan minimal ${required} proxy aktif untuk ${branches} cabang (tersedia ${enabledProxies.length}).`);
      }
    }

    const runtimePayload = {
      enabled: true,
      assignmentMode: mode,
      branchesPerProxy: bpp,
      defaultProtocol: plain.defaultProtocol || 'http',
      maxConsecutiveFailures: plain.maxConsecutiveFailures || 3,
      cooldownMinutes: plain.cooldownMinutes || 10,
      proxies: enabledProxies.map(p => p.url)
    };

    const targetFilePath = filePath || RUNTIME_PROXY_FILE;
    fs.mkdirSync(path.dirname(targetFilePath), { recursive: true });
    fs.writeFileSync(targetFilePath, JSON.stringify(runtimePayload, null, 2), { encoding: 'utf8', mode: 0o600 });

    return {
      enabled: true,
      mode,
      branchesPerProxy: bpp,
      filePath: targetFilePath,
      proxyCount: enabledProxies.length
    };
  },

  cleanupRuntimeProxyFile(filePath = RUNTIME_PROXY_FILE) {
    try {
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (e) {
      // Ignore cleanup errors
    }
  }
};

module.exports = scraperProxyService;
