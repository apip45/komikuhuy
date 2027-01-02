/**
 * ===========================================
 * AF-Komik Scraper - Override & Recovery Service
 * ===========================================
 *
 * Shared orchestration logic for single-comic override (`override-comic.js`)
 * and bulk provider recovery (`override-provider.js`).
 *
 * Strict invariants:
 * - Never deletes `komik` or `chapter` rows, and never alters their IDs/params
 * - Scrape-Before-Delete: never replaces chapter images unless newly scraped
 *   images are non-empty
 * - Exact slug / `komik_source` matching only (zero fuzzy title matching)
 * - Always distinguishes 404/unmatched vs transient/5xx/Cloudflare errors
 * - Always rethrows ProxyExhaustedError immediately
 */

const defaultLogger = require('../config/logger');
const { delayBetweenChapters: defaultDelayBetweenChapters } = require('../utils/delay');
const DefaultChapterService = require('./chapter.service');

const RESULT_JSON_START = '__OVERRIDE_RESULT_JSON_START__';
const RESULT_JSON_END = '__OVERRIDE_RESULT_JSON_END__';

const ALLOWED_MODES = ['selective', 'full-replace'];
const METADATA_FIELDS = ['title', 'description', 'synopsis', 'genres', 'status', 'author', 'comic_type'];
const ALL_OVERRIDE_FIELDS = ['thumbnail', ...METADATA_FIELDS];
const ALLOWED_CHAPTER_SCOPES = ['none', 'missing', 'selected', 'all'];

const isProxyExhaustedError = (err) => {
  return Boolean(err && (err.isProxyExhausted || err.code === 'PROXY_EXHAUSTED'));
};

const isNotFoundError = (err) => {
  if (!err || isProxyExhaustedError(err)) return false;

  const status = err.response?.status ?? err.status ?? err.statusCode ?? null;
  if (status === 404) return true;

  // Never classify auth/challenge/server/network errors as not-found
  if (status === 403 || status === 429 || (typeof status === 'number' && status >= 500)) {
    return false;
  }

  const code = String(err.code || '').toUpperCase();
  if (['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_NETWORK'].includes(code)) {
    return false;
  }

  const msg = String(err.message || '');
  if (/cloudflare|cf_clearance|timeout|timed out|socket hang up|\b(403|429|5\d{2})\b/i.test(msg)) {
    return false;
  }

  return /\b404\b|resource not found|not found|no exact slug match/i.test(msg);
};

const isEmptyValue = (value) => {
  return value === null || value === undefined || String(value).trim() === '';
};

const parseGenres = (raw) => {
  if (Array.isArray(raw)) {
    return raw.map(g => String(g || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed)
        ? parsed.map(g => String(g || '').trim()).filter(Boolean)
        : [];
    } catch (_) {
      return [];
    }
  }
  return [];
};

/**
 * Parse a chapter selector specification into exact numeric keys, numeric ranges,
 * and non-numeric exact chapter params.
 *
 * Examples:
 * - "1, 5, 10-15, 18.5"
 * - ["2", "prologue", "20-25"]
 *
 * @param {string|Array<string|number>} [spec='']
 * @returns {{ exactKeys: Set<string>, ranges: Array<{min: number, max: number}>, params: Set<string>, isEmpty: boolean }}
 */
const parseChapterSelector = (spec = '') => {
  const exactKeys = new Set();
  const ranges = [];
  const params = new Set();

  let tokens = [];
  if (Array.isArray(spec)) {
    tokens = spec.flatMap(item => String(item ?? '').split(','));
  } else if (typeof spec === 'string') {
    tokens = spec.split(',');
  } else if (typeof spec === 'number' && Number.isFinite(spec)) {
    tokens = [String(spec)];
  }

  for (const rawToken of tokens) {
    const token = String(rawToken || '').trim();
    if (!token) continue;

    // Range token: e.g. "10-15" or "1.5-3.5"
    const rangeMatch = token.match(/^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)$/);
    if (rangeMatch) {
      const min = Number(rangeMatch[1]);
      const max = Number(rangeMatch[2]);
      if (!Number.isFinite(min) || !Number.isFinite(max) || min < 0 || max < 0) {
        throw new Error(`Invalid chapter range "${token}"`);
      }
      if (min > max) {
        throw new Error(`Invalid chapter range "${token}": start (${min}) cannot be greater than end (${max})`);
      }
      ranges.push({ min, max });
      continue;
    }

    // Single numeric token: e.g. "5" or "18.5"
    if (/^\d+(?:\.\d+)?$/.test(token)) {
      const key = DefaultChapterService.toChapterNumberKey(token);
      if (key === null) {
        throw new Error(`Invalid chapter number "${token}"`);
      }
      exactKeys.add(key);
      continue;
    }

    // Non-numeric exact chapter param (e.g., "prologue", "chapter-special")
    params.add(token.toLowerCase());
  }

  const isEmpty = exactKeys.size === 0 && ranges.length === 0 && params.size === 0;
  return { exactKeys, ranges, params, isEmpty };
};

/**
 * Check if a chapter matches a parsed chapter selector.
 *
 * @param {number|null} chapterNumber
 * @param {string|null} chapterNumberKey
 * @param {string|null} chapterParam
 * @param {Object} selector
 * @returns {boolean}
 */
const matchesChapterSelector = (chapterNumber, chapterNumberKey, chapterParam, selector) => {
  if (!selector || selector.isEmpty) return false;

  if (chapterNumberKey !== null && selector.exactKeys.has(chapterNumberKey)) {
    return true;
  }

  if (chapterNumber !== null && Number.isFinite(chapterNumber)) {
    for (const r of selector.ranges) {
      if (chapterNumber >= r.min && chapterNumber <= r.max) {
        return true;
      }
    }
  }

  if (chapterParam && selector.params.has(String(chapterParam).trim().toLowerCase())) {
    return true;
  }

  return false;
};

/**
 * Normalize and validate override options for single or bulk overrides.
 *
 * @param {Object} [raw={}]
 * @returns {Object}
 */
const normalizeOverrideOptions = (raw = {}) => {
  const mode = String(raw.mode || 'selective').trim().toLowerCase();
  if (!ALLOWED_MODES.includes(mode)) {
    throw new Error(`Invalid override mode "${raw.mode}". Allowed: ${ALLOWED_MODES.join(', ')}`);
  }

  const skipImages = Boolean(raw.skipImages);
  const dryRun = Boolean(raw.dryRun);

  if (mode === 'full-replace') {
    const switchPrimary = raw.switchPrimary !== undefined ? Boolean(raw.switchPrimary) : true;
    return {
      mode,
      fields: [...ALL_OVERRIDE_FIELDS],
      chaptersScope: 'all',
      chapterSelector: parseChapterSelector(''),
      switchPrimary,
      skipImages,
      dryRun
    };
  }

  // Selective mode
  let rawFields = [];
  if (Array.isArray(raw.fields)) {
    rawFields = raw.fields.flatMap(f => String(f || '').split(','));
  } else if (typeof raw.fields === 'string' && raw.fields.trim()) {
    rawFields = raw.fields.split(',');
  }

  const fieldsSet = new Set();
  for (const item of rawFields) {
    const token = String(item || '').trim();
    if (!token) continue;
    const lower = token.toLowerCase();
    if (lower === 'metadata') {
      for (const mf of METADATA_FIELDS) fieldsSet.add(mf);
      continue;
    }
    const normalizedField = lower === 'comictype' ? 'comic_type' : lower;
    if (!ALL_OVERRIDE_FIELDS.includes(normalizedField)) {
      throw new Error(`Invalid override field "${token}". Allowed: ${ALL_OVERRIDE_FIELDS.join(', ')}, metadata`);
    }
    fieldsSet.add(normalizedField);
  }
  const fields = [...fieldsSet];

  const chapterSelector = parseChapterSelector(raw.chapterList || '');
  const hasExplicitScope = raw.chaptersScope !== undefined && raw.chaptersScope !== null && String(raw.chaptersScope).trim() !== '';
  const chaptersScope = hasExplicitScope
    ? String(raw.chaptersScope).trim().toLowerCase()
    : (!chapterSelector.isEmpty ? 'selected' : 'none');

  if (!ALLOWED_CHAPTER_SCOPES.includes(chaptersScope)) {
    throw new Error(`Invalid chapter scope "${chaptersScope}". Allowed: ${ALLOWED_CHAPTER_SCOPES.join(', ')}`);
  }

  if (chaptersScope === 'selected' && chapterSelector.isEmpty) {
    throw new Error('Chapter list (--chapter-list) is required when chapters scope is "selected"');
  }

  const switchPrimary = Boolean(raw.switchPrimary);

  if (fields.length === 0 && chaptersScope === 'none' && !switchPrimary) {
    throw new Error('At least one override action (fields, chapters, or switchPrimary) is required in selective mode');
  }

  return {
    mode,
    fields,
    chaptersScope,
    chapterSelector,
    switchPrimary,
    skipImages,
    dryRun
  };
};

/**
 * Resolve the scrape target identifier for a comic on the target provider.
 * Uses strictly explicit sourceId, komik_source mapping, or exact slug match.
 * Zero fuzzy title matching.
 *
 * @param {Object} comic
 * @param {string} targetSource
 * @param {Object} ctx
 * @returns {Promise<{ target: string|null, resolvedBy: string, reason?: string }>}
 */
const resolveTargetOnProvider = async (comic, targetSource, { explicitSourceId = null, provider, ComicService } = {}) => {
  const cleanTarget = String(targetSource || '').trim().toLowerCase();
  const explicit = explicitSourceId !== null && explicitSourceId !== undefined
    ? String(explicitSourceId).trim()
    : '';

  if (explicit) {
    return { target: explicit, resolvedBy: 'explicit_source_id' };
  }

  if (ComicService && typeof ComicService.getSourcesByComicId === 'function' && comic.id) {
    const mappings = await ComicService.getSourcesByComicId(comic.id);
    const match = Array.isArray(mappings)
      ? mappings.find(m => String(m?.source || '').toLowerCase() === cleanTarget && m?.source_id)
      : null;
    if (match) {
      return { target: String(match.source_id).trim(), resolvedBy: 'komik_source' };
    }
  }

  if (String(comic.source || 'komiku').toLowerCase() === cleanTarget && comic.source_id) {
    return { target: String(comic.source_id).trim(), resolvedBy: 'comic_source_id' };
  }

  if (cleanTarget === 'komiku') {
    return { target: comic.param, resolvedBy: 'exact_slug' };
  }

  if (cleanTarget === 'shinigami') {
    if (!provider || !provider.ComicListScraper || typeof provider.ComicListScraper.search !== 'function') {
      return { target: null, resolvedBy: 'unmatched', reason: 'Shinigami search scraper is unavailable' };
    }

    const queries = [];
    const seenQ = new Set();
    for (const candidate of [comic.title, String(comic.param || '').replace(/-/g, ' ')]) {
      const q = String(candidate || '').trim();
      const key = q.toLowerCase();
      if (q && !seenQ.has(key)) {
        seenQ.add(key);
        queries.push(q);
      }
    }

    const targetParam = String(comic.param || '').trim().toLowerCase();
    for (const q of queries) {
      const results = await provider.ComicListScraper.search(q, 20);
      const list = Array.isArray(results) ? results : [];
      const exact = list.find(item => item && String(item.param || '').trim().toLowerCase() === targetParam);
      if (exact && exact.sourceId) {
        return { target: String(exact.sourceId).trim(), resolvedBy: 'exact_slug' };
      }
    }

    return {
      target: null,
      resolvedBy: 'unmatched',
      reason: `No exact slug match on shinigami for "${comic.param}"`
    };
  }

  return { target: comic.param, resolvedBy: 'exact_slug' };
};

/**
 * Compute field diffs between existing DB comic row and freshly scraped detail.
 * Skips blank incoming values so existing non-empty fields are never wiped.
 *
 * @param {Object} comic
 * @param {Object} detail
 * @param {string[]} requestedFields
 * @returns {{ diffs: Object, updatesPayload: Object, changedFields: string[] }}
 */
const computeFieldDiffs = (comic, detail, requestedFields = []) => {
  const diffs = {};
  const updatesPayload = {};
  const changedFields = [];

  const fieldDefs = {
    thumbnail: { existingVal: comic.thumbnail, incomingVal: detail.thumbnail, updateKey: 'thumbnail' },
    title: { existingVal: comic.title, incomingVal: detail.title, updateKey: 'title' },
    description: { existingVal: comic.description, incomingVal: detail.description, updateKey: 'description' },
    synopsis: { existingVal: comic.synopsis, incomingVal: detail.synopsis, updateKey: 'synopsis' },
    genres: { existingVal: parseGenres(comic.genres), incomingVal: parseGenres(detail.genres), updateKey: 'genres', isArray: true },
    status: { existingVal: comic.status, incomingVal: detail.status, updateKey: 'status' },
    author: { existingVal: comic.author, incomingVal: detail.author, updateKey: 'author' },
    comic_type: { existingVal: comic.comic_type, incomingVal: detail.comicType, updateKey: 'comicType' }
  };

  for (const field of requestedFields) {
    const def = fieldDefs[field];
    if (!def) continue;

    if (def.isArray) {
      if (def.incomingVal.length === 0) continue;
      const beforeSorted = JSON.stringify([...def.existingVal].sort());
      const afterSorted = JSON.stringify([...def.incomingVal].sort());
      if (beforeSorted !== afterSorted) {
        diffs[field] = { from: def.existingVal, to: def.incomingVal };
        updatesPayload[def.updateKey] = def.incomingVal;
        changedFields.push(field);
      }
      continue;
    }

    if (isEmptyValue(def.incomingVal)) continue;

    const beforeStr = def.existingVal === null || def.existingVal === undefined ? null : String(def.existingVal);
    const afterStr = String(def.incomingVal);
    if (beforeStr !== afterStr) {
      diffs[field] = { from: beforeStr, to: afterStr };
      updatesPayload[def.updateKey] = def.incomingVal;
      changedFields.push(field);
    }
  }

  return { diffs, updatesPayload, changedFields };
};

/**
 * Plan in-place chapter replacements and missing chapter insertions.
 * Preserves unmatched old-only chapters (never deletes chapter rows).
 *
 * @param {Array} existingRows
 * @param {Array} scrapedChapters
 * @param {Object} opts
 * @param {string} opts.chaptersScope
 * @param {Object} opts.chapterSelector
 * @param {Object} [opts.chapterService=DefaultChapterService]
 * @returns {{ toReplace: Array, toInsert: Array, preservedOldOnlyCount: number }}
 */
const planChapterOperations = (
  existingRows = [],
  scrapedChapters = [],
  { chaptersScope = 'none', chapterSelector = parseChapterSelector(''), chapterService = DefaultChapterService } = {}
) => {
  const bySourceId = new Map();
  const byNumberKey = new Map();
  const byParam = new Map();

  for (const row of existingRows) {
    if (!row) continue;
    if (row.source_id) {
      bySourceId.set(String(row.source_id), row);
    }
    const rowNum = (row.chapter_number !== null && row.chapter_number !== undefined)
      ? row.chapter_number
      : chapterService.extractChapterNumber(row.chapter_label, row.param);
    const rowKey = chapterService.toChapterNumberKey(rowNum);
    if (rowKey !== null && !byNumberKey.has(rowKey)) {
      byNumberKey.set(rowKey, row);
    }
    if (row.param) {
      byParam.set(String(row.param), row);
    }
  }

  const matchedExistingIds = new Set();
  const seenIncomingKeys = new Set();
  const toReplace = [];
  const toInsert = [];

  for (const ch of (Array.isArray(scrapedChapters) ? scrapedChapters : [])) {
    if (!ch || !ch.param) continue;

    const chSourceId = ch.sourceId || ch.source_id || null;
    const chNum = chapterService.extractChapterNumber(
      ch.label,
      ch.param,
      ch.number ?? ch.chapterNumber ?? ch.chapter_number ?? null
    );
    const chKey = chapterService.toChapterNumberKey(chNum);

    const dedupeKey = chSourceId
      ? `sid:${chSourceId}`
      : (chKey !== null ? `num:${chKey}` : `param:${ch.param}`);
    if (seenIncomingKeys.has(dedupeKey)) continue;
    seenIncomingKeys.add(dedupeKey);

    let matched = null;
    if (chSourceId && bySourceId.has(String(chSourceId))) {
      matched = bySourceId.get(String(chSourceId));
    } else if (chKey !== null && byNumberKey.has(chKey)) {
      matched = byNumberKey.get(chKey);
    } else if (byParam.has(String(ch.param))) {
      matched = byParam.get(String(ch.param));
    }

    if (matched) {
      matchedExistingIds.add(matched.id);
    }

    let include = false;
    if (chaptersScope === 'all') {
      include = true;
    } else if (chaptersScope === 'missing') {
      include = !matched;
    } else if (chaptersScope === 'selected') {
      include = matchesChapterSelector(chNum, chKey, ch.param, chapterSelector);
    }

    if (!include) continue;

    if (matched) {
      toReplace.push({
        existing: matched,
        incoming: ch,
        chapterNumber: chNum,
        chapterKey: chKey
      });
    } else {
      toInsert.push({
        incoming: ch,
        chapterNumber: chNum,
        chapterKey: chKey
      });
    }
  }

  const preservedOldOnlyCount = existingRows.filter(r => r && !matchedExistingIds.has(r.id)).length;
  return { toReplace, toInsert, preservedOldOnlyCount };
};

/**
 * Execute override/replace orchestration for a single comic row.
 *
 * @param {Object} params
 * @returns {Promise<Object>} Structured override result
 */
const overrideSingleComic = async ({
  comic,
  targetSource,
  explicitSourceId = null,
  options = {},
  provider,
  getChapterTarget,
  services,
  delays = {},
  logger = defaultLogger,
  shouldStop = () => false
}) => {
  const { ComicService, ChapterService, ImageService } = services;
  const delayChaptersFn = delays.delayBetweenChapters || defaultDelayBetweenChapters;
  const cleanTarget = String(targetSource || '').trim().toLowerCase();
  const norm = normalizeOverrideOptions(options);

  const baseResult = {
    ok: false,
    status: 'failed',
    dryRun: norm.dryRun,
    mode: norm.mode,
    comic: {
      id: comic.id,
      param: comic.param,
      title: comic.title,
      previousSource: comic.source || 'komiku',
      previousSourceId: comic.source_id || null
    },
    target: {
      source: cleanTarget,
      sourceId: null,
      resolvedBy: null,
      url: null
    },
    fields: {
      requested: norm.fields,
      changed: [],
      diffs: {}
    },
    chapters: {
      scope: norm.chaptersScope,
      scrapedCount: 0,
      existingCount: 0,
      toReplaceCount: 0,
      toInsertCount: 0,
      preservedOldOnlyCount: 0,
      replaced: 0,
      inserted: 0,
      imagesReplaced: 0,
      imagesInserted: 0,
      failed: []
    },
    switchPrimary: {
      requested: norm.switchPrimary,
      applied: false,
      reason: null
    },
    reason: null
  };

  // 1. Resolve target identifier on target provider (exact match only)
  const resolved = await resolveTargetOnProvider(comic, cleanTarget, {
    explicitSourceId,
    provider,
    ComicService
  });
  baseResult.target.resolvedBy = resolved.resolvedBy;

  if (!resolved.target) {
    return {
      ...baseResult,
      ok: false,
      status: 'unmatched',
      reason: resolved.reason || `No target found on ${cleanTarget} for "${comic.param}"`
    };
  }
  baseResult.target.sourceId = resolved.target;

  // 2. Fetch fresh comic detail from target provider
  let detail;
  try {
    detail = await provider.ComicDetailScraper.scrape(resolved.target);
  } catch (err) {
    if (isProxyExhaustedError(err)) {
      throw err;
    }
    if (isNotFoundError(err) && resolved.resolvedBy === 'exact_slug') {
      return {
        ...baseResult,
        ok: false,
        status: 'unmatched',
        reason: err.message
      };
    }
    return {
      ...baseResult,
      ok: false,
      status: 'failed',
      reason: err.message
    };
  }

  if (!detail || typeof detail !== 'object') {
    return {
      ...baseResult,
      ok: false,
      status: 'failed',
      reason: `Empty comic detail returned from ${cleanTarget} for "${resolved.target}"`
    };
  }

  baseResult.target.sourceId = detail.sourceId || resolved.target;
  baseResult.target.url = detail.url || null;

  // 3. Load existing chapter keys and compute diffs / chapter plan
  const existingKeys = await ChapterService.getExistingChapterKeys(comic.id);
  const existingRows = Array.isArray(existingKeys.rows) ? existingKeys.rows : [];
  const scrapedChapters = Array.isArray(detail.chapters) ? detail.chapters : [];

  const { diffs, updatesPayload, changedFields } = computeFieldDiffs(comic, detail, norm.fields);
  const plan = planChapterOperations(existingRows, scrapedChapters, {
    chaptersScope: norm.chaptersScope,
    chapterSelector: norm.chapterSelector,
    chapterService: ChapterService
  });

  baseResult.fields.changed = changedFields;
  baseResult.fields.diffs = diffs;
  baseResult.chapters.scrapedCount = scrapedChapters.length;
  baseResult.chapters.existingCount = existingKeys.count;
  baseResult.chapters.toReplaceCount = plan.toReplace.length;
  baseResult.chapters.toInsertCount = plan.toInsert.length;
  baseResult.chapters.preservedOldOnlyCount = plan.preservedOldOnlyCount;

  // 4. Dry-run preview returns immediately with ZERO DB writes & ZERO chapter image scrapes
  if (norm.dryRun) {
    return {
      ...baseResult,
      ok: true,
      status: 'dry_run'
    };
  }

  // 5. Apply metadata / thumbnail changes (never altering komik.id or komik.param)
  if (changedFields.length > 0) {
    await ComicService.update(comic.param, {
      ...updatesPayload,
      markScraped: true
    });
    logger.info(`[OVERRIDE] [${comic.param}] Updated fields: ${changedFields.join(', ')}`);
  }

  // 6. Link provider mapping in komik_source
  await ComicService.linkSource(comic.id, {
    source: cleanTarget,
    sourceId: detail.sourceId || detail.param || resolved.target,
    sourceUrl: detail.url || null,
    isPrimary: false
  });

  let stopped = false;

  // 7. Process in-place chapter replacements (Scrape-Before-Delete)
  for (const item of plan.toReplace) {
    if (shouldStop()) {
      stopped = true;
      break;
    }

    if (norm.skipImages) {
      continue;
    }

    const chapterTarget = getChapterTarget(item.incoming);
    let images = [];
    try {
      const chData = await provider.ChapterScraper.scrape(chapterTarget, {
        comicParam: detail.param,
        chapterParam: item.incoming.param
      });
      images = Array.isArray(chData?.images)
        ? chData.images.filter(u => typeof u === 'string' && u.trim() !== '')
        : [];
    } catch (err) {
      if (isProxyExhaustedError(err)) {
        throw err;
      }
      logger.warn(`[OVERRIDE] [${comic.param}] Failed to scrape replacement chapter ${item.existing.param}: ${err.message}`);
      baseResult.chapters.failed.push({
        chapterId: item.existing.id,
        param: item.existing.param,
        action: 'replace',
        reason: err.message
      });
      continue;
    }

    if (images.length === 0) {
      logger.warn(`[OVERRIDE] [${comic.param}] No images returned for replacement chapter ${item.existing.param}; keeping existing images`);
      baseResult.chapters.failed.push({
        chapterId: item.existing.id,
        param: item.existing.param,
        action: 'replace',
        reason: 'No images returned'
      });
      continue;
    }

    const replaceRes = await ImageService.replaceChapterImages(item.existing.id, images, {
      source: cleanTarget,
      sourceId: item.incoming.sourceId || null
    });
    baseResult.chapters.replaced += 1;
    baseResult.chapters.imagesReplaced += replaceRes.inserted || 0;
    await delayChaptersFn();
  }

  // 8. Process missing chapter insertions (Scrape-Before-Insert when !skipImages)
  if (!stopped) {
    for (const item of plan.toInsert) {
      if (shouldStop()) {
        stopped = true;
        break;
      }

      let images = [];
      if (!norm.skipImages) {
        const chapterTarget = getChapterTarget(item.incoming);
        try {
          const chData = await provider.ChapterScraper.scrape(chapterTarget, {
            comicParam: detail.param,
            chapterParam: item.incoming.param
          });
          images = Array.isArray(chData?.images)
            ? chData.images.filter(u => typeof u === 'string' && u.trim() !== '')
            : [];
        } catch (err) {
          if (isProxyExhaustedError(err)) {
            throw err;
          }
          logger.warn(`[OVERRIDE] [${comic.param}] Failed to scrape new chapter ${item.incoming.param}: ${err.message}`);
          baseResult.chapters.failed.push({
            chapterId: null,
            param: item.incoming.param,
            action: 'insert',
            reason: err.message
          });
          continue;
        }

        if (images.length === 0) {
          logger.warn(`[OVERRIDE] [${comic.param}] No images returned for new chapter ${item.incoming.param}; skipping insert`);
          baseResult.chapters.failed.push({
            chapterId: null,
            param: item.incoming.param,
            action: 'insert',
            reason: 'No images returned'
          });
          continue;
        }
      }

      let insertParam = item.incoming.param;
      if (existingKeys.params.has(insertParam)) {
        insertParam = `${String(item.incoming.param).slice(0, Math.max(1, 255 - cleanTarget.length - 1))}-${cleanTarget}`;
      }

      const chRes = await ChapterService.insert({
        comicId: comic.id,
        param: insertParam,
        sourceId: item.incoming.sourceId || null,
        source: cleanTarget,
        number: item.chapterNumber,
        label: item.incoming.label,
        releaseDate: item.incoming.releaseDate || null
      });

      if (chRes.insertId) {
        existingKeys.params.add(insertParam);
        if (!norm.skipImages && images.length > 0) {
          const imgRes = await ImageService.bulkInsert(chRes.insertId, images);
          baseResult.chapters.imagesInserted += imgRes.inserted || 0;
        }
        baseResult.chapters.inserted += 1;
      }

      if (!norm.skipImages) {
        await delayChaptersFn();
      }
    }
  }

  // 9. Advance latest_chapter safely (never downgrade)
  if (!stopped && detail.latestChapter && typeof ComicService.updateLatestChapterIfHigher === 'function') {
    await ComicService.updateLatestChapterIfHigher(comic.id, comic.param, detail.latestChapter);
  }

  // 10. Switch primary provider if requested and safe
  if (norm.switchPrimary && !stopped) {
    const totalPlanned = plan.toReplace.length + plan.toInsert.length;
    if (
      norm.chaptersScope === 'all' &&
      !norm.skipImages &&
      totalPlanned > 0 &&
      baseResult.chapters.replaced === 0 &&
      baseResult.chapters.inserted === 0
    ) {
      baseResult.switchPrimary.applied = false;
      baseResult.switchPrimary.reason = 'Skipped primary switch because all planned chapter overrides failed';
      logger.warn(`[OVERRIDE] [${comic.param}] ${baseResult.switchPrimary.reason}`);
    } else {
      await ComicService.switchPrimarySource(comic.id, {
        source: cleanTarget,
        sourceId: detail.sourceId || detail.param || resolved.target,
        sourceUrl: detail.url || null
      });
      baseResult.switchPrimary.applied = true;
    }
  }

  if (stopped) {
    baseResult.status = 'paused_stopped';
    baseResult.ok = true;
    baseResult.reason = 'Stopped gracefully before completing all chapters';
  } else if (baseResult.chapters.failed.length > 0) {
    baseResult.status = 'completed_with_warnings';
    baseResult.ok = true;
  } else {
    baseResult.status = 'completed';
    baseResult.ok = true;
  }

  return baseResult;
};

/**
 * Emit structured JSON result surrounded by sentinel markers for parser consumers.
 *
 * @param {Object} result
 */
const emitResultJson = (result) => {
  console.log(RESULT_JSON_START);
  console.log(JSON.stringify(result));
  console.log(RESULT_JSON_END);
};

module.exports = {
  RESULT_JSON_START,
  RESULT_JSON_END,
  ALLOWED_MODES,
  METADATA_FIELDS,
  ALL_OVERRIDE_FIELDS,
  ALLOWED_CHAPTER_SCOPES,
  isProxyExhaustedError,
  isNotFoundError,
  parseChapterSelector,
  matchesChapterSelector,
  normalizeOverrideOptions,
  resolveTargetOnProvider,
  computeFieldDiffs,
  planChapterOperations,
  overrideSingleComic,
  emitResultJson
};
