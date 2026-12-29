/**
 * ===========================================
 * AF-Komik V2 - Comic Controller
 * ===========================================
 * 
 * Controller for handling comic-related requests.
 * Provides both web (EJS) and API (JSON) handlers.
 * 
 * Data Flow:
 * 1. Request comes in (web or API)
 * 2. Controller validates parameters
 * 3. Controller calls MySQL models to fetch data
 * 4. Controller renders EJS view or returns JSON
 * 
 * Error Handling:
 * - Invalid params: 400 Bad Request
 * - Not found: 404 Not Found
 * - Server error: 500 Internal Server Error
 */

const logger = require('../utils/smartLogger');
const ComicModel = require('../models/mysql/comic.model');
const ChapterModel = require('../models/mysql/chapter.model');
const { ReadChapter, Bookmark, ReadingHistory } = require('../models/mongo');
const { ok, notFound, badRequest, serverError } = require('../utils/apiResponse');
const { cacheService } = require('../services/cacheService');

const ALLOWED_TYPES = ['manga', 'manhwa', 'manhua'];
const ALLOWED_STATUSES = ['ongoing', 'completed', 'hiatus'];
const ALLOWED_SORTS = ['latest', 'newest', 'title_asc', 'title_desc'];

function parseComicFilters(query = {}) {
  const keyword = typeof (query.search || query.q) === 'string'
    ? (query.search || query.q).trim()
    : '';
  const genre = typeof query.genre === 'string' ? query.genre.trim() : '';
  const rawType = typeof query.type === 'string' ? query.type.trim().toLowerCase() : '';
  const rawStatus = typeof query.status === 'string' ? query.status.trim().toLowerCase() : '';
  const rawSort = typeof query.sort === 'string' ? query.sort.trim().toLowerCase() : 'latest';

  return {
    keyword,
    genre,
    type: ALLOWED_TYPES.includes(rawType) ? rawType : '',
    status: ALLOWED_STATUSES.includes(rawStatus) ? rawStatus : '',
    sort: ALLOWED_SORTS.includes(rawSort) ? rawSort : 'latest'
  };
}

/**
 * Comic controller with web and API handlers
 */
const ComicController = {
  
  // ===========================================
  // WEB HANDLERS (EJS Rendering)
  // ===========================================
  
  /**
   * Render comic list page
   * 
   * GET /comics
   * 
   * Fetches list of comics from MySQL and renders EJS template.
   * Supports pagination via query params.
   * 
   * Query Parameters:
   * - page: Page number (default: 1)
   * - limit: Items per page (default: 20)
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   * @param {Function} next - Express next middleware
   */
  async listComicsPage(req, res, next) {
    logger.debug('[COMIC_CTRL] listComicsPage() - Rendering comic list');
    logger.info(`Comic list page requested`);
    
    try {
      // Parse pagination parameters
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
      const offset = (page - 1) * limit;
      
      // Parse search and filter parameters
      const { keyword, genre, type, status, sort } = parseComicFilters(req.query);
      
      logger.debug(`[COMIC_CTRL] Params: page=${page}, keyword="${keyword}", genre="${genre}", type="${type}", status="${status}", sort="${sort}"`);
      
      // Fetch genres from cache (HOT tier, rarely changes)
      const allGenres = await cacheService.getOrFetch(
        cacheService.genresKey(),
        async () => {
          logger.debug('[COMIC_CTRL] Cache MISS: Fetching genres from database');
          return await ComicModel.getAllGenres();
        },
        'hot',
        86400 // 24 hours - genres rarely change
      );
      
      // Build cache key for comic list with filters
      const filters = {};
      if (keyword) filters.keyword = keyword;
      if (genre) filters.genre = genre;
      if (type) filters.type = type;
      if (status) filters.status = status;
      if (sort && sort !== 'latest') filters.sort = sort;
      
      const cacheKey = cacheService.comicListKey(page, limit, filters);
      
      // Try to get comic list and total from cache
      const cachedData = await cacheService.getOrFetch(
        cacheKey,
        async () => {
          logger.debug(`[COMIC_CTRL] Cache MISS: ${cacheKey}`);
          logger.info(`Comic list cache MISS - fetching from database`);
          
          // Fetch comics with search and filter
          const [comics, total] = await Promise.all([
            ComicModel.searchAndFilter({ keyword, genre, type, status, sort, limit, offset }),
            ComicModel.countSearchResults({ keyword, genre, type, status })
          ]);
          
          return { comics, total };
        },
        'warm',
        600 // 10 minutes - longer TTL for list pages
      );
      
      const { comics, total } = cachedData;
      
      // Calculate pagination metadata
      const totalPages = Math.ceil(total / limit);
      
      logger.debug(`[COMIC_CTRL] Found ${comics.length} comics (total: ${total})`);
      logger.info(`Comic list: ${comics.length} of ${total} comics`);
      
      // Get user from request (if logged in)
      const user = req.user ? req.user.getPublicProfile() : null;
      
      // Render EJS template
      res.render('pages/comics', {
        title: keyword ? `Search: ${keyword} - AF-Komik` : 'Daftar Komik - AF-Komik',
        currentPage: 'comics',
        user,
        comics,
        allGenres,
        search: {
          keyword,
          genre,
          type,
          status,
          sort
        },
        pagination: {
          current: page,
          total: totalPages,
          limit,
          totalItems: total,
          hasNext: page < totalPages,
          hasPrev: page > 1
        }
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] listComicsPage() - Error: ${error.message}`);
      logger.error(`Comic list page error: ${error.message}`);
      next(error);
    }
  },
  
  /**
   * Render comic detail page
   * 
   * GET /comics/:param
   * 
   * Fetches comic details and chapter list from MySQL.
   * Renders 404 page if comic not found.
   * 
   * URL Parameters:
   * - param: Comic URL slug (e.g., "one-piece")
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   * @param {Function} next - Express next middleware
   */
  async getComicDetailPage(req, res, next) {
    const { param } = req.params;
    const { sort = 'desc' } = req.query; // Get sort parameter from query string, default to 'desc'
    
    logger.debug(`[COMIC_CTRL] getComicDetailPage() - Comic: ${param}, sort: ${sort}`);
    logger.info(`Comic detail page requested: ${param}, sort: ${sort}`);
    
    try {
      // Validate param
      if (!param || typeof param !== 'string') {
        logger.debug('[COMIC_CTRL] Invalid param provided');
        return res.status(400).render('errors/404', {
          title: '404 - Not Found',
          message: 'Invalid comic parameter'
        });
      }
      
      // Try to get comic and chapters from cache
      const comicCacheKey = cacheService.comicKey(param);
      const chaptersCacheKey = cacheService.comicChaptersKey(param);
      
      let comic = cacheService.get(comicCacheKey, 'warm');
      let chapters = cacheService.get(chaptersCacheKey, 'warm');
      
      if (!comic) {
        // Cache MISS - fetch comic from database
        logger.debug(`[COMIC_CTRL] Cache MISS: ${comicCacheKey}`);
        comic = await ComicModel.findByParam(param);
        
        // Handle not found
        if (!comic) {
          logger.debug(`[COMIC_CTRL] Comic not found: ${param}`);
          logger.warn(`Comic not found: ${param}`);
          return res.status(404).render('errors/404', {
            title: '404 - Komik Tidak Ditemukan',
            message: `Komik dengan param "${param}" tidak ditemukan.`
          });
        }
        
        // Cache comic data (30 min)
        cacheService.set(comicCacheKey, comic, 'warm', 1800);
        logger.debug(`[COMIC_CTRL] Cached comic: ${comicCacheKey}`);
      } else {
        logger.debug(`[COMIC_CTRL] Cache HIT: ${comicCacheKey}`);
      }
      
      if (!chapters) {
        // Cache MISS - fetch chapters from database  
        logger.debug(`[COMIC_CTRL] Cache MISS: ${chaptersCacheKey}`);
        chapters = await ChapterModel.findByComicId(comic.id, 'asc');
        
        // Cache chapters list (30 min)
        cacheService.set(chaptersCacheKey, chapters, 'warm', 1800);
        logger.debug(`[COMIC_CTRL] Cached chapters: ${chaptersCacheKey} (${chapters.length} items)`);
      } else {
        logger.debug(`[COMIC_CTRL] Cache HIT: ${chaptersCacheKey} (${chapters.length} items)`);
      }
      
      // Sort a shallow copy so cached array (useClones: false) is never mutated in-place
      const normalizedSort = sort === 'asc' ? 'asc' : 'desc';
      const sortedChapters = ChapterModel.sortChaptersByNumber(chapters, normalizedSort);
      
      // First chapter should always be the one with lowest chapter number
      const firstChapter = ChapterModel.sortChaptersByNumber(chapters, 'asc')[0] || null;
      
      logger.debug(`[COMIC_CTRL] Found comic "${comic.title}" with ${sortedChapters.length} chapters`);
      logger.info(`Comic detail: "${comic.title}" - ${sortedChapters.length} chapters`);
      
      // Get user from request (if logged in)
      const user = req.user ? req.user.getPublicProfile() : null;
      
      // Fetch read chapters, bookmark status, and last read chapter for logged-in users
      let readChapterIds = [];
      let isBookmarked = false;
      let lastRead = null;
      
      if (req.user) {
        try {
          [readChapterIds, isBookmarked, lastRead] = await Promise.all([
            ReadChapter.getReadChapterIds(req.user._id, comic.id),
            Bookmark.isBookmarked(req.user._id, param),
            ReadingHistory.getLastRead(req.user._id, param.toLowerCase())
          ]);
          logger.debug(`[COMIC_CTRL] User has read ${readChapterIds.length} chapters, bookmarked: ${isBookmarked}, lastRead: ${lastRead?.chapterParam || 'none'}`);
        } catch (error) {
          logger.error(`[COMIC_CTRL] Failed to fetch read chapters or bookmark status: ${error.message}`);
          logger.error(`Failed to fetch read chapters or bookmark status: ${error.message}`);
          // Continue without read status (defaults remain: [], false, null)
        }
      }
      
      // Render EJS template
      res.render('pages/comic-detail', {
        title: `${comic.title} - AF-Komik`,
        currentPage: 'comics',
        user,
        comic,
        chapters: sortedChapters,
        firstChapter,
        lastRead,
        chapterCount: sortedChapters.length,
        readChapterIds,
        currentSort: normalizedSort,
        isBookmarked,
        query: req.query
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] getComicDetailPage() - Error: ${error.message}`);
      logger.error(`Comic detail page error: ${error.message}`);
      next(error);
    }
  },
  
  // ===========================================
  // API HANDLERS (JSON Response)
  // ===========================================
  
  /**
   * API: Get list of comics
   * 
   * GET /api/comics
   * 
   * Returns paginated list of comics in JSON format.
   * 
   * Query Parameters:
   * - page: Page number (default: 1)
   * - limit: Items per page (default: 20, max: 50)
   * 
   * Response:
   * {
   *   status: "success",
   *   message: "Comics retrieved successfully",
   *   data: {
   *     comics: [...],
   *     pagination: { current, total, limit, totalItems }
   *   }
   * }
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async listComicsAPI(req, res) {
    logger.debug('[COMIC_CTRL] listComicsAPI() - API request for comic list');
    logger.info(`API: Comic list requested`);
    
    try {
      // Parse pagination parameters
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
      const offset = (page - 1) * limit;
      
      logger.debug(`[COMIC_CTRL] API Pagination: page=${page}, limit=${limit}`);
      
      // Build cache key for simple comic list (no filters)
      const cacheKey = cacheService.comicListKey(page, limit, {});
      
      // Try to get from cache
      const cachedData = await cacheService.getOrFetch(
        cacheKey,
        async () => {
          logger.debug(`[COMIC_CTRL] API: Cache MISS: ${cacheKey}`);
          logger.info(`Comic list API cache MISS`);
          
          // Fetch comics from database
          const [comics, total] = await Promise.all([
            ComicModel.findAll({ limit, offset }),
            ComicModel.count()
          ]);
          
          return { comics, total };
        },
        'warm',
        600 // 10 minutes
      );
      
      const { comics, total } = cachedData;
      
      const totalPages = Math.ceil(total / limit);
      
      logger.debug(`[COMIC_CTRL] API: Found ${comics.length} comics`);
      logger.info(`API: Comic list - ${comics.length} of ${total} comics`);
      
      // Return JSON response
      return ok(res, 'Comics retrieved successfully', {
        comics,
        pagination: {
          current: page,
          total: totalPages,
          limit,
          totalItems: total,
          hasNext: page < totalPages,
          hasPrev: page > 1
        }
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] listComicsAPI() - Error: ${error.message}`);
      logger.error(`API: Comic list error: ${error.message}`);
      return serverError(res, 'Failed to retrieve comics');
    }
  },
  
  /**
   * API: Get comic detail
   * 
   * GET /api/comics/:param
   * 
   * Returns comic details with chapter count in JSON format.
   * 
   * URL Parameters:
   * - param: Comic URL slug (e.g., "one-piece")
   * 
   * Response:
   * {
   *   status: "success",
   *   message: "Comic retrieved successfully",
   *   data: {
   *     comic: {...},
   *     chapterCount: number
   *   }
   * }
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getComicDetailAPI(req, res) {
    const { param } = req.params;
    
    logger.debug(`[COMIC_CTRL] getComicDetailAPI() - Comic: ${param}`);
    logger.info(`API: Comic detail requested: ${param}`);
    
    try {
      // Validate param
      if (!param || typeof param !== 'string') {
        logger.debug('[COMIC_CTRL] API: Invalid param');
        return badRequest(res, 'Invalid comic parameter');
      }
      
      // Use cache for comic detail API
      const cacheKey = `comic:detail:${param}`;
      
      const data = await cacheService.getOrFetch(
        cacheKey,
        async () => {
          logger.debug(`[COMIC_CTRL] API: Cache MISS: ${cacheKey}`);
          
          // Fetch comic from database
          const comic = await ComicModel.findByParam(param);
          
          if (!comic) {
            return null; // Will be handled after getOrFetch
          }
          
          // Get chapter count
          const chapterCount = await ChapterModel.countByComicId(comic.id);
          
          return { comic, chapterCount };
        },
        'warm',
        1800 // 30 minutes
      );
      
      // Handle not found
      if (!data || !data.comic) {
        logger.debug(`[COMIC_CTRL] API: Comic not found: ${param}`);
        logger.warn(`API: Comic not found: ${param}`);
        return notFound(res, 'Comic not found');
      }
      
      const { comic, chapterCount } = data;
      
      logger.debug(`[COMIC_CTRL] API: Found comic "${comic.title}"`);
      logger.info(`API: Comic detail: "${comic.title}"`);
      
      // Return JSON response
      return ok(res, 'Comic retrieved successfully', {
        comic,
        chapterCount
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] getComicDetailAPI() - Error: ${error.message}`);
      logger.error(`API: Comic detail error: ${error.message}`);
      return serverError(res, 'Failed to retrieve comic');
    }
  },
  
  /**
   * API: Get chapters for a comic
   * 
   * GET /api/comics/:param/chapters
   * 
   * Returns all chapters for a specific comic.
   * 
   * URL Parameters:
   * - param: Comic URL slug (e.g., "one-piece")
   * 
   * Response:
   * {
   *   status: "success",
   *   message: "Chapters retrieved successfully",
   *   data: {
   *     comic: { param, title },
   *     chapters: [...],
   *     total: number
   *   }
   * }
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getChaptersAPI(req, res) {
    const { param } = req.params;
    
    logger.debug(`[COMIC_CTRL] getChaptersAPI() - Comic: ${param}`);
    logger.info(`API: Chapters requested for: ${param}`);
    
    try {
      // Validate param
      if (!param || typeof param !== 'string') {
        logger.debug('[COMIC_CTRL] API: Invalid param');
        return badRequest(res, 'Invalid comic parameter');
      }
      
      // Reuse same cache entries as getComicDetailPage to avoid key shape collisions
      const comicCacheKey = cacheService.comicKey(param);
      const chaptersCacheKey = cacheService.comicChaptersKey(param);
      
      let comic = cacheService.get(comicCacheKey, 'warm');
      if (!comic) {
        logger.debug(`[COMIC_CTRL] API: Cache MISS: ${comicCacheKey}`);
        comic = await ComicModel.findByParam(param);
        if (!comic) {
          logger.debug(`[COMIC_CTRL] API: Comic not found: ${param}`);
          logger.warn(`API: Comic not found: ${param}`);
          return notFound(res, 'Comic not found');
        }
        cacheService.set(comicCacheKey, comic, 'warm', 1800);
      }
      
      let chapters = cacheService.get(chaptersCacheKey, 'warm');
      if (!chapters) {
        logger.debug(`[COMIC_CTRL] API: Cache MISS: ${chaptersCacheKey}`);
        chapters = await ChapterModel.findByComicId(comic.id);
        cacheService.set(chaptersCacheKey, chapters, 'warm', 1800);
      }
      
      const chapterList = Array.isArray(chapters) ? [...chapters] : [];
      
      logger.debug(`[COMIC_CTRL] API: Found ${chapterList.length} chapters`);
      logger.info(`API: Chapters for "${comic.title}": ${chapterList.length}`);
      
      // Return JSON response
      return ok(res, 'Chapters retrieved successfully', {
        comic: {
          param: comic.param,
          title: comic.title
        },
        chapters: chapterList,
        total: chapterList.length
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] getChaptersAPI() - Error: ${error.message}`);
      logger.error(`API: Chapters error: ${error.message}`);
      return serverError(res, 'Failed to retrieve chapters');
    }
  },

  /**
   * API: Search and filter comics
   * 
   * GET /api/comics/search
   * 
   * Search comics by title and filter by genre with pagination.
   * 
   * Query Parameters:
   * - q or search: Search keyword
   * - genre: Genre filter
   * - page: Page number (default: 1)
   * - limit: Items per page (default: 20, max: 50)
   * 
   * Response:
   * {
   *   status: "success",
   *   message: "Search results retrieved",
   *   data: {
   *     comics: [...],
   *     search: { keyword, genre },
   *     pagination: {...}
   *   }
   * }
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async searchComicsAPI(req, res) {
    logger.debug('[COMIC_CTRL] searchComicsAPI() - API search request');
    logger.info(`API: Comic search requested`);
    
    try {
      // Parse parameters
      const page = Math.max(1, parseInt(req.query.page) || 1);
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
      const offset = (page - 1) * limit;
      
      const { keyword, genre, type, status, sort } = parseComicFilters(req.query);
      
      logger.debug(`[COMIC_CTRL] API Search: keyword="${keyword}", genre="${genre}", type="${type}", status="${status}", sort="${sort}", page=${page}`);
      
      // Build cache key with filters
      const filters = {};
      if (keyword) filters.keyword = keyword;
      if (genre) filters.genre = genre;
      if (type) filters.type = type;
      if (status) filters.status = status;
      if (sort && sort !== 'latest') filters.sort = sort;
      
      const cacheKey = cacheService.comicListKey(page, limit, filters);
      
      // Try to get from cache
      const cachedData = await cacheService.getOrFetch(
        cacheKey,
        async () => {
          logger.debug(`[COMIC_CTRL] API Search: Cache MISS: ${cacheKey}`);
          logger.info(`Comic search cache MISS - keyword: ${keyword}, genre: ${genre}, type: ${type}, status: ${status}, sort: ${sort}`);
          
          // Search and filter
          const [comics, total] = await Promise.all([
            ComicModel.searchAndFilter({ keyword, genre, type, status, sort, limit, offset }),
            ComicModel.countSearchResults({ keyword, genre, type, status })
          ]);
          
          return { comics, total };
        },
        'warm',
        600 // 10 minutes
      );
      
      const { comics, total } = cachedData;
      
      const totalPages = Math.ceil(total / limit);
      
      logger.debug(`[COMIC_CTRL] API Search: Found ${comics.length} of ${total} results`);
      logger.info(`API: Search results - ${comics.length} of ${total} comics`);
      
      // Return JSON response
      return ok(res, 'Search results retrieved', {
        comics,
        search: {
          keyword,
          genre,
          type,
          status,
          sort
        },
        pagination: {
          current: page,
          total: totalPages,
          limit,
          totalItems: total,
          hasNext: page < totalPages,
          hasPrev: page > 1
        }
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] searchComicsAPI() - Error: ${error.message}`);
      logger.error(`API: Search error: ${error.message}`);
      return serverError(res, 'Failed to search comics');
    }
  },

  /**
   * API: Get all genres
   * 
   * GET /api/comics/genres
   * 
   * Returns list of all unique genres.
   * 
   * Response:
   * {
   *   status: "success",
   *   message: "Genres retrieved",
   *   data: {
   *     genres: ["Action", "Adventure", ...],
   *     total: number
   *   }
   * }
   * 
   * @param {Object} req - Express request object
   * @param {Object} res - Express response object
   */
  async getGenresAPI(req, res) {
    logger.debug('[COMIC_CTRL] getGenresAPI() - API genres request');
    logger.info(`API: Genres list requested`);
    
    try {
      // Get genres from cache (HOT tier, 24h TTL)
      const genres = await cacheService.getOrFetch(
        cacheService.genresKey(),
        async () => {
          logger.debug('[COMIC_CTRL] API: Cache MISS - Fetching genres from database');
          logger.info('Genres cache MISS - fetching from database');
          return await ComicModel.getAllGenres();
        },
        'hot',
        86400 // 24 hours - genres are almost static
      );
      
      logger.debug(`[COMIC_CTRL] API: Found ${genres.length} unique genres`);
      logger.info(`API: ${genres.length} genres retrieved`);
      
      return ok(res, 'Genres retrieved', {
        genres,
        total: genres.length
      });
      
    } catch (error) {
      logger.error(`[COMIC_CTRL] getGenresAPI() - Error: ${error.message}`);
      logger.error(`API: Genres error: ${error.message}`);
      return serverError(res, 'Failed to retrieve genres');
    }
  },
  
  // ===========================================
  // CACHE HELPERS
  // ===========================================
  
  /**
   * Invalidate comic cache
   * 
   * Call this when a comic is updated (metadata or chapters changed).
   * Clears all cached data for a specific comic.
   * 
   * @param {string} comicParam - Comic URL param
   * @returns {number} Number of cache entries cleared
   */
  invalidateComicCache(comicParam) {
    const count = cacheService.invalidateComic(comicParam);
    logger.debug(`[COMIC_CTRL] Invalidated cache for comic: ${comicParam} (${count} entries)`);
    logger.info(`Cache invalidated: comic ${comicParam}`);
    return count;
  },
  
  /**
   * Invalidate all comic caches
   * 
   * Use when multiple comics are updated (e.g., after scraper run).
   * 
   * @returns {number} Number of cache entries cleared
   */
  invalidateAllComicCaches() {
    let count = 0;
    
    // Clear comic detail caches
    count += cacheService.clearByPattern('comic:');
    
    // Clear comic list caches (pagination + search + filters)
    count += cacheService.clearByPattern('comics:list');
    
    logger.debug(`[COMIC_CTRL] Invalidated ALL comic caches (${count} entries)`);
    logger.info(`All comic caches invalidated: ${count} entries`);
    return count;
  },
  
  /**
   * Invalidate comic list cache
   * 
   * Call this when comic list needs refresh (new comic added, comic removed, etc.).
   * Clears all paginated list caches including search and filter results.
   * 
   * @returns {number} Number of cache entries cleared
   */
  invalidateComicListCache() {
    const count = cacheService.clearByPattern('comics:list');
    logger.debug(`[COMIC_CTRL] Invalidated comic list cache (${count} entries)`);
    logger.info(`Comic list cache invalidated: ${count} entries`);
    return count;
  },
  
  /**
   * Invalidate genres cache
   * 
   * Call this when genres are updated (new genre added, genre removed, etc.).
   * Since genres are cached for 24 hours, call this after genre changes.
   * 
   * @returns {number} Number of cache entries cleared
   */
  invalidateGenresCache() {
    const deleted = cacheService.delete(cacheService.genresKey());
    logger.debug(`[COMIC_CTRL] Invalidated genres cache (${deleted} entries)`);
    logger.info('Genres cache invalidated');
    return deleted;
  }
};

module.exports = ComicController;
