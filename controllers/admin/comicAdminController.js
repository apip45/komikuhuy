/**
 * ===========================================
 * AF-Komik V2 - Comic Admin Controller
 * ===========================================
 *
 * Handles admin comic management, manual metadata editing,
 * multi-provider source linking/unlinking, single-comic override
 * (preview + execute), and bulk provider recovery.
 *
 * Strictly spawns standalone CLI scripts in scraper/ through
 * services/scraperRunnerService.js (never imports scraper code).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { ComicModel, ChapterModel } = require('../../models/mysql');
const { cacheService } = require('../../services/cacheService');
const statsService = require('../../services/statsService');
const scraperRunner = require('../../services/scraperRunnerService');
const scraperProxyService = require('../../services/scraperProxyService');
const logger = require('../../utils/smartLogger');
const {
  successResponse,
  errorResponse,
  ok,
  badRequest,
  notFound,
  conflict,
  serverError
} = require('../../utils/apiResponse');

const ALLOWED_SOURCES = ['komiku', 'shinigami'];
const ALLOWED_STATUSES = ['Ongoing', 'Completed', 'Hiatus', 'Dropped'];
const ALLOWED_COMIC_TYPES = ['Manga', 'Manhwa', 'Manhua', 'Webtoon', 'Other'];
const ALLOWED_OVERRIDE_MODES = ['selective', 'full-replace'];
const ALLOWED_OVERRIDE_FIELDS = [
  'thumbnail', 'title', 'description', 'synopsis',
  'genres', 'status', 'author', 'comic_type', 'metadata'
];
const ALLOWED_CHAPTER_SCOPES = ['none', 'missing', 'selected', 'all'];

const CHAPTER_LIST_REGEX = /^[0-9a-zA-Z.,\-\s_]+$/;

function parseBoolean(val, fallback = false) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function isValidHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (e) {
    return false;
  }
}

function matchCanonicalEnum(raw, allowed) {
  if (raw === null || raw === undefined) return null;
  const lower = String(raw).trim().toLowerCase();
  return allowed.find(item => item.toLowerCase() === lower) || null;
}

function parseFieldsList(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  const items = Array.isArray(raw)
    ? raw.flatMap(v => String(v || '').split(','))
    : String(raw).split(',');
  const result = [];
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    const normalized = clean === 'comictype' ? 'comic_type' : clean;
    if (!ALLOWED_OVERRIDE_FIELDS.includes(normalized)) {
      throw new Error(`Invalid override field "${item}". Allowed: ${ALLOWED_OVERRIDE_FIELDS.join(', ')}`);
    }
    if (!result.includes(normalized)) {
      result.push(normalized);
    }
  }
  return result;
}

function cleanupFilesSafe(files = []) {
  for (const filePath of files) {
    if (filePath) {
      scraperProxyService.cleanupRuntimeProxyFile(filePath);
    }
  }
}

/**
 * Validate and normalize manual edit payload for PUT /api/admin/comics/:param.
 * Strictly ignores id, param, source, and source_id.
 *
 * @param {Object} body
 * @returns {{ updates: Object, errors: Object }}
 */
function validateManualEditPayload(body = {}) {
  const updates = {};
  const errors = {};

  if (Object.prototype.hasOwnProperty.call(body, 'title')) {
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      errors.title = 'Title cannot be empty';
    } else if (title.length > 500) {
      errors.title = 'Title must be at most 500 characters';
    } else {
      updates.title = title;
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'thumbnail')) {
    const rawThumb = body.thumbnail;
    if (rawThumb === null || rawThumb === '' || (typeof rawThumb === 'string' && !rawThumb.trim())) {
      updates.thumbnail = null;
    } else if (typeof rawThumb !== 'string' || rawThumb.trim().length > 1000 || !isValidHttpUrl(rawThumb)) {
      errors.thumbnail = 'Thumbnail must be a valid http:// or https:// URL (max 1000 characters)';
    } else {
      updates.thumbnail = rawThumb.trim();
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'description')) {
    const val = body.description;
    if (val === null || val === '') {
      updates.description = null;
    } else if (typeof val !== 'string' || val.length > 5000) {
      errors.description = 'Description must be a string up to 5000 characters';
    } else {
      updates.description = val.trim() || null;
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'synopsis')) {
    const val = body.synopsis;
    if (val === null || val === '') {
      updates.synopsis = null;
    } else if (typeof val !== 'string' || val.length > 20000) {
      errors.synopsis = 'Synopsis must be a string up to 20000 characters';
    } else {
      updates.synopsis = val.trim() || null;
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'genres')) {
    const rawGenres = body.genres;
    let list = [];
    if (Array.isArray(rawGenres)) {
      list = rawGenres;
    } else if (typeof rawGenres === 'string') {
      list = rawGenres.split(',');
    } else if (rawGenres !== null && rawGenres !== undefined) {
      errors.genres = 'Genres must be an array or comma-separated string';
    }

    if (!errors.genres) {
      const cleaned = [];
      let tooLong = false;
      for (const item of list) {
        const g = String(item || '').trim();
        if (!g) continue;
        if (g.length > 60) {
          tooLong = true;
          break;
        }
        if (!cleaned.some(existing => existing.toLowerCase() === g.toLowerCase())) {
          cleaned.push(g);
        }
      }
      if (tooLong) {
        errors.genres = 'Each genre must be at most 60 characters';
      } else if (cleaned.length > 30) {
        errors.genres = 'Maximum 30 genres allowed';
      } else {
        updates.genres = cleaned;
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'status')) {
    const matched = matchCanonicalEnum(body.status, ALLOWED_STATUSES);
    if (!matched) {
      errors.status = `Status must be one of: ${ALLOWED_STATUSES.join(', ')}`;
    } else {
      updates.status = matched;
    }
  }

  const hasComicType = Object.prototype.hasOwnProperty.call(body, 'comic_type');
  const hasComicTypeAlias = Object.prototype.hasOwnProperty.call(body, 'comicType');
  if (hasComicType || hasComicTypeAlias) {
    const rawType = hasComicType ? body.comic_type : body.comicType;
    const matched = matchCanonicalEnum(rawType, ALLOWED_COMIC_TYPES);
    if (!matched) {
      errors.comic_type = `Comic type must be one of: ${ALLOWED_COMIC_TYPES.join(', ')}`;
    } else {
      updates.comic_type = matched;
    }
  }

  if (Object.prototype.hasOwnProperty.call(body, 'author')) {
    const val = body.author;
    if (val === null || val === '') {
      updates.author = null;
    } else if (typeof val !== 'string' || val.trim().length > 255) {
      errors.author = 'Author must be a string up to 255 characters';
    } else {
      updates.author = val.trim() || null;
    }
  }

  const hasLatest = Object.prototype.hasOwnProperty.call(body, 'latest_chapter');
  const hasLatestAlias = Object.prototype.hasOwnProperty.call(body, 'latestChapter');
  if (hasLatest || hasLatestAlias) {
    const rawLatest = hasLatest ? body.latest_chapter : body.latestChapter;
    if (rawLatest === null || rawLatest === '') {
      updates.latest_chapter = null;
    } else if (typeof rawLatest !== 'string' || rawLatest.trim().length > 50) {
      errors.latest_chapter = 'Latest chapter must be a string up to 50 characters';
    } else {
      updates.latest_chapter = rawLatest.trim() || null;
    }
  }

  return { updates, errors };
}

/**
 * Validate and build safe CLI arguments for override-comic.js.
 *
 * @param {string} param
 * @param {Object} body
 * @param {Object|null} runtimeProxy
 * @param {Object} opts
 * @returns {{ args: string[], options: Object }}
 */
function buildOverrideComicArgs(param, body = {}, runtimeProxy = null, { dryRun = false } = {}) {
  const source = String(body.source || '').trim().toLowerCase();
  if (!ALLOWED_SOURCES.includes(source)) {
    throw new Error(`Invalid provider source "${body.source}". Allowed: ${ALLOWED_SOURCES.join(', ')}`);
  }

  const mode = String(body.mode || 'selective').trim().toLowerCase();
  if (!ALLOWED_OVERRIDE_MODES.includes(mode)) {
    throw new Error(`Invalid override mode "${body.mode}". Allowed: ${ALLOWED_OVERRIDE_MODES.join(', ')}`);
  }

  const fields = mode === 'selective' ? parseFieldsList(body.fields) : [];
  const rawScope = body.chaptersScope !== undefined ? body.chaptersScope : body.chapters;
  const chapterList = body.chapterList !== undefined && body.chapterList !== null
    ? String(body.chapterList).trim()
    : '';

  if (chapterList) {
    if (chapterList.length > 500 || !CHAPTER_LIST_REGEX.test(chapterList)) {
      throw new Error('Invalid chapterList format. Use numbers, ranges (e.g. 1-5), decimals, or slugs separated by commas.');
    }
  }

  let chaptersScope = rawScope !== undefined && rawScope !== null && String(rawScope).trim() !== ''
    ? String(rawScope).trim().toLowerCase()
    : (chapterList ? 'selected' : (mode === 'full-replace' ? 'all' : 'none'));

  if (!ALLOWED_CHAPTER_SCOPES.includes(chaptersScope)) {
    throw new Error(`Invalid chapters scope "${chaptersScope}". Allowed: ${ALLOWED_CHAPTER_SCOPES.join(', ')}`);
  }

  if (mode === 'selective' && chaptersScope === 'selected' && !chapterList) {
    throw new Error('chapterList is required when chaptersScope is "selected"');
  }

  const sourceId = body.sourceId !== undefined && body.sourceId !== null
    ? String(body.sourceId).trim()
    : '';
  if (sourceId) {
    if (sourceId.length > 255 || sourceId.startsWith('--')) {
      throw new Error('Invalid sourceId value');
    }
  }

  const switchPrimary = body.switchPrimary !== undefined
    ? parseBoolean(body.switchPrimary, mode === 'full-replace')
    : (mode === 'full-replace');
  const skipImages = parseBoolean(body.skipImages, false);

  if (mode === 'selective' && fields.length === 0 && chaptersScope === 'none' && !chapterList && !switchPrimary) {
    throw new Error('Select at least one override action (fields, chapters, or switchPrimary) in selective mode');
  }

  const args = [
    '--comic', String(param),
    '--source', source,
    '--mode', mode
  ];

  if (sourceId) {
    args.push('--source-id', sourceId);
  }
  if (mode === 'selective') {
    if (fields.length > 0) {
      args.push('--fields', fields.join(','));
    }
    args.push('--chapters', chaptersScope);
    if (chapterList) {
      args.push('--chapter-list', chapterList);
    }
  }

  args.push(switchPrimary ? '--switch-primary' : '--no-switch-primary');
  if (skipImages) args.push('--skip-images');

  if (runtimeProxy && runtimeProxy.enabled && runtimeProxy.filePath) {
    args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
  } else {
    args.push('--proxy-mode', 'off');
  }

  if (dryRun) {
    args.push('--dry-run', '--json');
  }

  return {
    args,
    options: {
      source,
      sourceId: sourceId || null,
      mode,
      fields,
      chaptersScope: mode === 'full-replace' ? 'all' : chaptersScope,
      chapterList: chapterList || null,
      switchPrimary,
      skipImages,
      dryRun: Boolean(dryRun),
      proxyMode: runtimeProxy ? runtimeProxy.mode : 'off'
    }
  };
}

/**
 * Validate and build safe CLI arguments for override-provider.js.
 *
 * @param {Object} body
 * @param {Object|null} runtimeProxy
 * @returns {{ args: string[], options: Object }}
 */
function buildBulkOverrideArgs(body = {}, runtimeProxy = null) {
  const from = String(body.from || '').trim().toLowerCase();
  const to = String(body.to || '').trim().toLowerCase();

  if (!ALLOWED_SOURCES.includes(from)) {
    throw new Error(`Invalid "from" provider "${body.from}". Allowed: ${ALLOWED_SOURCES.join(', ')}`);
  }
  if (!ALLOWED_SOURCES.includes(to)) {
    throw new Error(`Invalid "to" provider "${body.to}". Allowed: ${ALLOWED_SOURCES.join(', ')}`);
  }
  if (from === to) {
    throw new Error('"from" and "to" providers must be different');
  }

  const mode = String(body.mode || 'full-replace').trim().toLowerCase();
  if (!ALLOWED_OVERRIDE_MODES.includes(mode)) {
    throw new Error(`Invalid override mode "${body.mode}". Allowed: ${ALLOWED_OVERRIDE_MODES.join(', ')}`);
  }

  const fields = mode === 'selective' ? parseFieldsList(body.fields) : [];
  const rawScope = body.chaptersScope !== undefined ? body.chaptersScope : body.chapters;
  const chaptersScope = rawScope !== undefined && rawScope !== null && String(rawScope).trim() !== ''
    ? String(rawScope).trim().toLowerCase()
    : (mode === 'full-replace' ? 'all' : 'none');

  if (!ALLOWED_CHAPTER_SCOPES.includes(chaptersScope)) {
    throw new Error(`Invalid chapters scope "${chaptersScope}". Allowed: ${ALLOWED_CHAPTER_SCOPES.join(', ')}`);
  }

  const limitRaw = body.limit !== undefined && body.limit !== '' ? parseInt(body.limit, 10) : 0;
  const limit = Number.isInteger(limitRaw) && limitRaw >= 0 ? Math.min(10000, limitRaw) : NaN;
  if (Number.isNaN(limit)) {
    throw new Error('Limit must be an integer between 0 and 10000');
  }

  const switchPrimary = body.switchPrimary !== undefined
    ? parseBoolean(body.switchPrimary, mode === 'full-replace')
    : (mode === 'full-replace');
  const skipImages = parseBoolean(body.skipImages, false);
  const resume = parseBoolean(body.resume, false);
  const reset = parseBoolean(body.reset, false);
  const retryFailed = parseBoolean(body.retryFailed, false);
  const retryUnmatched = parseBoolean(body.retryUnmatched, false);
  const dryRun = parseBoolean(body.dryRun, false);

  if (mode === 'selective' && fields.length === 0 && chaptersScope === 'none' && !switchPrimary) {
    throw new Error('Select at least one override action (fields, chapters, or switchPrimary) in selective mode');
  }

  const args = [
    '--from', from,
    '--to', to,
    '--mode', mode
  ];

  if (mode === 'selective') {
    if (fields.length > 0) args.push('--fields', fields.join(','));
    args.push('--chapters', chaptersScope);
  }

  args.push(switchPrimary ? '--switch-primary' : '--no-switch-primary');
  if (skipImages) args.push('--skip-images');
  if (limit > 0) args.push('--limit', String(limit));
  if (resume) args.push('--resume');
  if (reset) args.push('--reset');
  if (retryFailed) args.push('--retry-failed');
  if (retryUnmatched) args.push('--retry-unmatched');
  if (dryRun) args.push('--dry-run');

  if (runtimeProxy && runtimeProxy.enabled && runtimeProxy.filePath) {
    args.push('--proxy-mode', runtimeProxy.mode, '--proxy-file', runtimeProxy.filePath);
  } else {
    args.push('--proxy-mode', 'off');
  }

  return {
    args,
    options: {
      from,
      to,
      mode,
      fields,
      chaptersScope: mode === 'full-replace' ? 'all' : chaptersScope,
      limit,
      switchPrimary,
      skipImages,
      resume,
      reset,
      retryFailed,
      retryUnmatched,
      dryRun,
      proxyMode: runtimeProxy ? runtimeProxy.mode : 'off'
    }
  };
}

/**
 * Safely read bulk provider override checkpoint files from scraper/.
 *
 * @returns {Object}
 */
function readBulkOverrideCheckpoints() {
  const pairs = [
    { key: 'shinigami-to-komiku', filename: 'progress-override-shinigami-to-komiku.json' },
    { key: 'komiku-to-shinigami', filename: 'progress-override-komiku-to-shinigami.json' }
  ];
  const checkpoints = {};
  for (const pair of pairs) {
    const filePath = path.join(scraperRunner.SCRAPER_DIR, pair.filename);
    try {
      if (fs.existsSync(filePath)) {
        checkpoints[pair.key] = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } else {
        checkpoints[pair.key] = null;
      }
    } catch (e) {
      checkpoints[pair.key] = null;
    }
  }
  return checkpoints;
}

const ComicAdminController = {
  _helpers: {
    ALLOWED_SOURCES,
    ALLOWED_STATUSES,
    ALLOWED_COMIC_TYPES,
    ALLOWED_OVERRIDE_MODES,
    ALLOWED_OVERRIDE_FIELDS,
    ALLOWED_CHAPTER_SCOPES,
    isValidHttpUrl,
    validateManualEditPayload,
    buildOverrideComicArgs,
    buildBulkOverrideArgs,
    readBulkOverrideCheckpoints
  },

  /**
   * GET /admin/comics
   * Render Admin Comics Management page
   */
  async comicsPage(req, res) {
    try {
      const [sourceBreakdown, proxyConfig] = await Promise.all([
        ComicModel.getSourceBreakdown(),
        scraperProxyService.getConfig().catch(() => null)
      ]);
      const scraperStatus = scraperRunner.getStatus();
      const checkpoints = readBulkOverrideCheckpoints();

      return res.render('pages/admin/comics', {
        title: 'Manajemen Komik - AF-Komik',
        pageTitle: 'Manajemen Komik',
        page: 'comics',
        layout: 'layouts/admin',
        currentPath: '/admin/comics',
        sourceBreakdown,
        scraperStatus,
        checkpoints,
        proxyConfig
      });
    } catch (error) {
      logger.error('Failed to render admin comics page', { category: 'admin', err: error });
      return res.status(500).render('pages/error', {
        title: 'Server Error',
        message: 'Failed to load comic management page',
        statusCode: 500
      });
    }
  },

  /**
   * GET /admin/comics/:param
   * Render single comic edit, source link & override page
   */
  async comicManagePage(req, res) {
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return res.redirect('/admin/comics?error=not_found');
      }

      const [sources, chapterCount, proxyConfig] = await Promise.all([
        ComicModel.getSourcesByComicId(comic.id),
        ChapterModel.countByComicIdAdmin(comic.id),
        scraperProxyService.getConfig().catch(() => null)
      ]);
      const scraperStatus = scraperRunner.getStatus();

      return res.render('pages/admin/comic-manage', {
        title: `Kelola: ${comic.title} - AF-Komik`,
        pageTitle: 'Kelola Komik',
        page: 'comics',
        layout: 'layouts/admin',
        currentPath: '/admin/comics',
        comic,
        sources,
        chapterCount,
        proxyConfig,
        scraperStatus
      });
    } catch (error) {
      logger.error('Failed to render comic manage page', { category: 'admin', err: error });
      return res.redirect('/admin/comics?error=load_failed');
    }
  },

  /**
   * GET /api/admin/comics
   * List comics with search, filter, sort, pagination, and linked sources
   */
  async listComics(req, res) {
    try {
      const keyword = String(req.query.q || req.query.keyword || '').trim();
      const rawSource = String(req.query.source || '').trim().toLowerCase();
      const source = ALLOWED_SOURCES.includes(rawSource) ? rawSource : '';
      const status = matchCanonicalEnum(req.query.status, ALLOWED_STATUSES) || '';
      const type = matchCanonicalEnum(req.query.type, ALLOWED_COMIC_TYPES) || '';
      const sort = ['updated', 'latest', 'title_asc', 'title_desc'].includes(req.query.sort)
        ? req.query.sort
        : 'updated';
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
      const offset = (page - 1) * limit;

      const [rows, total, sourceBreakdown] = await Promise.all([
        ComicModel.findAllAdmin({ keyword, source, status, type, sort, limit, offset }),
        ComicModel.countAdmin({ keyword, source, status, type }),
        ComicModel.getSourceBreakdown()
      ]);

      const sourcesMap = await ComicModel.getSourcesByComicIds(rows.map(r => r.id));
      const items = rows.map(row => ({
        ...row,
        sources: sourcesMap.get(Number(row.id)) || []
      }));

      return ok(res, 'Comics retrieved successfully', {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.max(1, Math.ceil(total / limit))
        },
        sourceBreakdown
      });
    } catch (error) {
      logger.error('Admin listComics error', { category: 'admin', err: error });
      return serverError(res, 'Failed to retrieve comics');
    }
  },

  /**
   * GET /api/admin/comics/:param
   * Retrieve comic detail, linked sources, and paginated chapters
   */
  async getComicDetail(req, res) {
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const chapterPage = Math.max(1, parseInt(req.query.chapterPage, 10) || 1);
      const chapterLimit = Math.min(200, Math.max(1, parseInt(req.query.chapterLimit, 10) || 50));
      const chapterOffset = (chapterPage - 1) * chapterLimit;
      const rawChSource = String(req.query.chapterSource || '').trim().toLowerCase();
      const chapterSource = ALLOWED_SOURCES.includes(rawChSource) ? rawChSource : '';

      const [sources, chapters, chapterTotal] = await Promise.all([
        ComicModel.getSourcesByComicId(comic.id),
        ChapterModel.findByComicIdAdmin(comic.id, { source: chapterSource, limit: chapterLimit, offset: chapterOffset }),
        ChapterModel.countByComicIdAdmin(comic.id, { source: chapterSource })
      ]);

      return ok(res, 'Comic detail retrieved successfully', {
        comic,
        sources,
        chapters,
        chaptersPagination: {
          page: chapterPage,
          limit: chapterLimit,
          total: chapterTotal,
          totalPages: Math.max(1, Math.ceil(chapterTotal / chapterLimit))
        }
      });
    } catch (error) {
      logger.error('Admin getComicDetail error', { category: 'admin', err: error });
      return serverError(res, 'Failed to retrieve comic detail');
    }
  },

  /**
   * PUT /api/admin/comics/:param
   * Manual edit of allowlisted comic metadata/thumbnail fields
   */
  async updateComic(req, res) {
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const { updates, errors } = validateManualEditPayload(req.body || {});
      if (Object.keys(errors).length > 0) {
        return badRequest(res, 'Validation failed', errors);
      }
      if (Object.keys(updates).length === 0) {
        return badRequest(res, 'No valid editable fields provided');
      }

      const result = await ComicModel.updateFields(comic.param, updates);

      cacheService.invalidateComic(comic.param);
      cacheService.invalidateComic(comic.id);
      cacheService.invalidateHomepage();
      cacheService.delete(cacheService.genresKey());
      statsService.invalidateCache();

      logger.audit('admin.comic_manual_edit', {
        adminId: req.session?.userId ? String(req.session.userId) : null,
        param: comic.param,
        comicId: comic.id,
        changedFields: result.changedFields,
        ip: req.ip || null
      });

      const updated = await ComicModel.findByParamAdmin(comic.param);
      return ok(res, 'Comic updated successfully', {
        comic: updated,
        changedFields: result.changedFields
      });
    } catch (error) {
      logger.error('Admin updateComic error', { category: 'admin', err: error });
      return serverError(res, 'Failed to update comic');
    }
  },

  /**
   * POST /api/admin/comics/:param/sources
   * Manually link a secondary provider mapping in komik_source
   */
  async linkComicSource(req, res) {
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const source = String(req.body?.source || '').trim().toLowerCase();
      const sourceId = String(req.body?.sourceId || req.body?.source_id || '').trim();
      const rawUrl = req.body?.sourceUrl !== undefined ? req.body.sourceUrl : req.body?.source_url;
      const sourceUrl = rawUrl !== undefined && rawUrl !== null && String(rawUrl).trim() !== ''
        ? String(rawUrl).trim()
        : null;

      if (!ALLOWED_SOURCES.includes(source)) {
        return badRequest(res, `Invalid source. Allowed: ${ALLOWED_SOURCES.join(', ')}`);
      }
      if (!sourceId || sourceId.length > 255) {
        return badRequest(res, 'sourceId is required (max 255 characters)');
      }
      if (sourceUrl && (sourceUrl.length > 1000 || !isValidHttpUrl(sourceUrl))) {
        return badRequest(res, 'sourceUrl must be a valid http:// or https:// URL (max 1000 characters)');
      }

      const sources = await ComicModel.linkSource(comic.id, {
        source,
        sourceId,
        sourceUrl,
        isPrimary: false
      });

      logger.audit('admin.comic_source_linked', {
        adminId: req.session?.userId ? String(req.session.userId) : null,
        param: comic.param,
        comicId: comic.id,
        source,
        sourceId,
        ip: req.ip || null
      });

      return ok(res, 'Provider source linked successfully', { sources });
    } catch (error) {
      if (error.code === 'CONFLICT_SOURCE_ID') {
        return conflict(res, 'Provider sourceId is already linked to another comic');
      }
      logger.error('Admin linkComicSource error', { category: 'admin', err: error });
      return serverError(res, 'Failed to link provider source');
    }
  },

  /**
   * DELETE /api/admin/comics/:param/sources/:source
   * Remove a secondary provider mapping (blocks primary source removal)
   */
  async unlinkComicSource(req, res) {
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const source = String(req.params.source || '').trim().toLowerCase();
      if (!ALLOWED_SOURCES.includes(source)) {
        return badRequest(res, `Invalid source. Allowed: ${ALLOWED_SOURCES.join(', ')}`);
      }

      const unlinkRes = await ComicModel.unlinkSource(comic.id, source);
      if (!unlinkRes.deleted) {
        if (unlinkRes.reason === 'is_primary') {
          return badRequest(res, 'Cannot unlink the primary provider source');
        }
        return notFound(res, 'Provider source mapping not found');
      }

      logger.audit('admin.comic_source_unlinked', {
        adminId: req.session?.userId ? String(req.session.userId) : null,
        param: comic.param,
        comicId: comic.id,
        source,
        ip: req.ip || null
      });

      const sources = await ComicModel.getSourcesByComicId(comic.id);
      return ok(res, 'Provider source unlinked successfully', { sources });
    } catch (error) {
      logger.error('Admin unlinkComicSource error', { category: 'admin', err: error });
      return serverError(res, 'Failed to unlink provider source');
    }
  },

  /**
   * POST /api/admin/comics/:param/override/preview
   * Execute dry-run preview via override-comic.js without acquiring global lock
   */
  async previewComicOverride(req, res) {
    let tempProxyPath = null;
    try {
      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const proxyModeOverride = req.body?.proxyMode
        ? String(req.body.proxyMode).trim().toLowerCase()
        : null;

      let runtimeProxy = null;
      if (proxyModeOverride !== 'off') {
        const uniqueName = `.runtime-proxies-preview-${crypto.randomBytes(6).toString('hex')}.json`;
        const candidatePath = path.join(scraperRunner.SCRAPER_DIR, uniqueName);
        try {
          runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
            branches: 1,
            proxyModeOverride,
            filePath: candidatePath
          });
          if (runtimeProxy.filePath) {
            tempProxyPath = runtimeProxy.filePath;
          }
        } catch (proxyErr) {
          return badRequest(res, proxyErr.message);
        }
      }

      let built;
      try {
        built = buildOverrideComicArgs(comic.param, req.body || {}, runtimeProxy, { dryRun: true });
      } catch (valErr) {
        cleanupFilesSafe([tempProxyPath]);
        return badRequest(res, valErr.message);
      }

      const outcome = await scraperRunner.runReadOnlyCommand({
        script: 'override-comic.js',
        args: built.args,
        timeoutMs: 45000,
        cleanupFiles: tempProxyPath ? [tempProxyPath] : []
      });

      if (outcome.timedOut) {
        return errorResponse(res, 504, 'Override preview timed out');
      }
      if (outcome.status === 'paused_proxy_exhausted') {
        return errorResponse(
          res,
          503,
          outcome.parsedJson?.reason || 'All configured proxies are blocked or exhausted',
          { preview: outcome.parsedJson }
        );
      }
      if (!outcome.parsedJson) {
        logger.warn('Failed to parse override preview output', {
          category: 'admin',
          param: comic.param,
          exitCode: outcome.exitCode
        });
        return serverError(res, 'Failed to parse override preview output');
      }

      return ok(res, 'Override preview ready', { preview: outcome.parsedJson });
    } catch (error) {
      cleanupFilesSafe([tempProxyPath]);
      logger.error('Admin previewComicOverride error', { category: 'admin', err: error });
      return serverError(res, 'Failed to generate override preview');
    }
  },

  /**
   * POST /api/admin/comics/:param/override
   * Launch background single-comic override job via scraperRunnerService
   */
  async executeComicOverride(req, res) {
    let runtimeProxyFile = null;
    try {
      if (scraperRunner.isRunning()) {
        const activeType = scraperRunner.getStatus().activeJob?.type || 'another';
        return conflict(res, `Another scraper job (${activeType}) is already running`);
      }

      const param = String(req.params.param || '').trim();
      const comic = await ComicModel.findByParamAdmin(param);
      if (!comic) {
        return notFound(res, 'Comic not found');
      }

      const proxyModeOverride = req.body?.proxyMode
        ? String(req.body.proxyMode).trim().toLowerCase()
        : null;

      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches: 1,
          proxyModeOverride
        });
        runtimeProxyFile = runtimeProxy.filePath || null;
      } catch (proxyErr) {
        return badRequest(res, proxyErr.message);
      }

      let built;
      try {
        built = buildOverrideComicArgs(comic.param, req.body || {}, runtimeProxy, { dryRun: false });
      } catch (valErr) {
        cleanupFilesSafe([runtimeProxyFile]);
        return badRequest(res, valErr.message);
      }

      const adminId = req.session?.userId || null;
      scraperRunner.startSingleProcess({
        type: 'override',
        script: 'override-comic.js',
        args: built.args,
        options: { ...built.options, param: comic.param },
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxyFile ? [runtimeProxyFile] : []
      }).catch((err) => {
        logger.error('Single comic override background error', { category: 'scraper', err });
      });

      logger.audit('admin.comic_override_started', {
        adminId: adminId ? String(adminId) : null,
        param: comic.param,
        comicId: comic.id,
        ...built.options,
        ip: req.ip || null
      });

      return successResponse(res, 202, 'Comic override job started', {
        type: 'override',
        param: comic.param,
        options: built.options
      });
    } catch (error) {
      cleanupFilesSafe([runtimeProxyFile]);
      logger.error('Admin executeComicOverride error', { category: 'admin', err: error });
      return serverError(res, 'Failed to start comic override job');
    }
  },

  /**
   * GET /api/admin/comics/bulk-override/status
   * Return active job status, provider breakdown, and bulk override checkpoints
   */
  async getBulkOverrideStatus(req, res) {
    try {
      const status = scraperRunner.getStatus();
      const sourceBreakdown = await ComicModel.getSourceBreakdown();
      const checkpoints = readBulkOverrideCheckpoints();

      return ok(res, 'Bulk override status retrieved', {
        running: status.running,
        activeJob: status.activeJob,
        lastBulkOverride: status.types['bulk-override'] || null,
        sourceBreakdown,
        checkpoints
      });
    } catch (error) {
      logger.error('Admin getBulkOverrideStatus error', { category: 'admin', err: error });
      return serverError(res, 'Failed to retrieve bulk override status');
    }
  },

  /**
   * POST /api/admin/comics/bulk-override
   * Launch background bulk provider recovery job via scraperRunnerService
   */
  async executeBulkOverride(req, res) {
    let runtimeProxyFile = null;
    try {
      if (scraperRunner.isRunning()) {
        const activeType = scraperRunner.getStatus().activeJob?.type || 'another';
        return conflict(res, `Another scraper job (${activeType}) is already running`);
      }

      // Validate override arguments before writing any temp proxy file
      try {
        buildBulkOverrideArgs(req.body || {}, null);
      } catch (valErr) {
        return badRequest(res, valErr.message);
      }

      const proxyModeOverride = req.body?.proxyMode
        ? String(req.body.proxyMode).trim().toLowerCase()
        : null;

      let runtimeProxy;
      try {
        runtimeProxy = await scraperProxyService.prepareRuntimeProxyFile({
          branches: 1,
          proxyModeOverride
        });
        runtimeProxyFile = runtimeProxy.filePath || null;
      } catch (proxyErr) {
        return badRequest(res, proxyErr.message);
      }

      const built = buildBulkOverrideArgs(req.body || {}, runtimeProxy);
      const adminId = req.session?.userId || null;

      scraperRunner.startSingleProcess({
        type: 'bulk-override',
        script: 'override-provider.js',
        args: built.args,
        options: built.options,
        triggeredBy: adminId,
        trigger: 'manual',
        cleanupFiles: runtimeProxyFile ? [runtimeProxyFile] : []
      }).catch((err) => {
        logger.error('Bulk override background error', { category: 'scraper', err });
      });

      logger.audit('admin.bulk_override_started', {
        adminId: adminId ? String(adminId) : null,
        ...built.options,
        ip: req.ip || null
      });

      return successResponse(res, 202, 'Bulk provider override job started', {
        type: 'bulk-override',
        options: built.options
      });
    } catch (error) {
      cleanupFilesSafe([runtimeProxyFile]);
      logger.error('Admin executeBulkOverride error', { category: 'admin', err: error });
      return serverError(res, 'Failed to start bulk override job');
    }
  }
};

module.exports = ComicAdminController;
