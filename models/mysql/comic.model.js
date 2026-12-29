/**
 * ===========================================
 * AF-Komik V2 - Comic Model (MySQL)
 * ===========================================
 * 
 * Data access layer for the 'komik' table in MySQL.
 * Provides async methods to query comic data with logging.
 * 
 * Table: komik
 * - id: Primary key (INT, AUTO_INCREMENT)
 * - param: URL slug (VARCHAR, UNIQUE) - e.g., "one-piece"
 * - title: Comic title (VARCHAR)
 * - thumbnail: Cover image URL (VARCHAR)
 * - description: Short description (TEXT)
 * - synopsis: Full story synopsis (TEXT)
 * - genres: JSON array of genre strings
 * - latest_chapter: Latest chapter label (VARCHAR)
 * - created_at: Timestamp
 * - updated_at: Timestamp
 * 
 * All methods use prepared statements for security.
 */

const { query } = require('../../config/mysql');
const logger = require('../../utils/smartLogger');

/**
 * Comic model with database operations
 */
const ComicModel = {
  
  /**
   * Find all comics with optional pagination
   * 
   * Retrieves a list of comics ordered by update date (newest first).
   * Use limit and offset for pagination.
   * 
   * SQL Query:
   * SELECT id, param, title, thumbnail, description, genres, latest_chapter, updated_at
   * FROM komik
   * ORDER BY updated_at DESC
   * LIMIT ? OFFSET ?
   * 
   * @param {Object} options - Query options
   * @param {number} options.limit - Maximum number of results (default: 20)
   * @param {number} options.offset - Number of results to skip (default: 0)
   * @returns {Promise<Array>} Array of comic objects
   */
  async findAll({ limit = 20, offset = 0 } = {}) {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] findAll() - Fetching comics`, { limit, offset });
    
    try {
      // SQL: Select comics with essential fields for listing
      // ORDER BY updated_at DESC to show recently updated first
      const sql = `
        SELECT 
          id, 
          param, 
          title, 
          thumbnail, 
          description, 
          genres, 
          latest_chapter, 
          status,
          author,
          comic_type,
          source,
          updated_at
        FROM komik
        ORDER BY updated_at DESC
        LIMIT ? OFFSET ?
      `;
      
      const results = await query(sql, [limit, offset]);
      const duration = Date.now() - startTime;
      
      logger.info(`[COMIC_MODEL] findAll() - Found ${results.length} comics in ${duration}ms`);
      
      // Parse genres JSON for each comic (stored as JSON string in DB)
      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] findAll() - Error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Find a single comic by its URL param (slug)
   * 
   * Retrieves complete comic details including synopsis.
   * Used for comic detail page.
   * 
   * SQL Query:
   * SELECT * FROM komik WHERE param = ?
   * 
   * @param {string} param - Comic URL slug (e.g., "one-piece")
   * @returns {Promise<Object|null>} Comic object or null if not found
   */
  async findByParam(param) {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] findByParam() - Looking for comic: "${param}"`, { param });
    
    try {
      // SQL: Select all fields for detail page
      // Using param (slug) as the unique identifier from URL
      const sql = `
        SELECT 
          id, 
          param, 
          title, 
          thumbnail, 
          description, 
          synopsis, 
          genres, 
          latest_chapter, 
          status,
          author,
          comic_type,
          source,
          created_at, 
          updated_at
        FROM komik
        WHERE param = ?
        LIMIT 1
      `;
      
      const results = await query(sql, [param]);
      const duration = Date.now() - startTime;
      
      if (results.length === 0) {
        logger.warn(`[COMIC_MODEL] findByParam() - Comic not found: "${param}" (${duration}ms)`, { param, duration });
        return null;
      }
      
      const comic = results[0];
      logger.info(`[COMIC_MODEL] findByParam() - Found: "${comic.title}" in ${duration}ms`, { title: comic.title, duration });
      
      // Parse genres JSON
      return {
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      };
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] findByParam() - Error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Find a comic by its ID
   * 
   * Used internally for validation and relations.
   * 
   * SQL Query:
   * SELECT * FROM komik WHERE id = ?
   * 
   * @param {number} id - Comic ID
   * @returns {Promise<Object|null>} Comic object or null if not found
   */
  async findById(id) {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] findById() - Looking for comic ID: ${id}`, { id });
    
    try {
      const sql = `
        SELECT 
          id, 
          param, 
          title, 
          thumbnail, 
          description, 
          synopsis, 
          genres, 
          latest_chapter, 
          status,
          author,
          comic_type,
          source,
          created_at, 
          updated_at
        FROM komik
        WHERE id = ?
        LIMIT 1
      `;
      
      const results = await query(sql, [id]);
      const duration = Date.now() - startTime;
      
      if (results.length === 0) {
        logger.warn(`[COMIC_MODEL] findById() - Comic ID ${id} not found (${duration}ms)`, { id, duration });
        return null;
      }
      
      const comic = results[0];
      logger.info(`[COMIC_MODEL] findById() - Found: "${comic.title}" in ${duration}ms`, { title: comic.title, duration });
      
      return {
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      };
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] findById() - Error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Count total number of comics
   * 
   * Used for pagination metadata.
   * 
   * SQL Query:
   * SELECT COUNT(*) as total FROM komik
   * 
   * @returns {Promise<number>} Total comic count
   */
  async count() {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] count() - Counting total comics`);
    
    try {
      const sql = `SELECT COUNT(*) as total FROM komik`;
      const results = await query(sql);
      const duration = Date.now() - startTime;
      
      const total = results[0].total;
      logger.info(`[COMIC_MODEL] count() - Total: ${total} comics in ${duration}ms`, { total, duration });
      
      return total;
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] count() - Error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Search comics by title
   * 
   * Performs case-insensitive search on title field.
   * 
   * SQL Query:
   * SELECT * FROM komik WHERE title LIKE ? ORDER BY updated_at DESC LIMIT ?
   * 
   * @param {string} keyword - Search keyword
   * @param {number} limit - Maximum results (default: 20)
   * @returns {Promise<Array>} Array of matching comics
   */
  async search(keyword, limit = 20) {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] search() - Searching for: "${keyword}"`);
    logger.debug(`Comic.search: keyword="${keyword}", limit=${limit}`);
    
    try {
      // SQL: Search with LIKE for partial matching
      // Using % wildcards for contains search
      const sql = `
        SELECT 
          id, 
          param, 
          title, 
          thumbnail, 
          description, 
          genres, 
          latest_chapter, 
          status,
          author,
          comic_type,
          source,
          updated_at
        FROM komik
        WHERE title LIKE ?
        ORDER BY updated_at DESC
        LIMIT ?
      `;
      
      const results = await query(sql, [`%${keyword}%`, limit]);
      const duration = Date.now() - startTime;
      
      logger.debug(`[COMIC_MODEL] search() - Found ${results.length} results for "${keyword}" (${duration}ms)`);
      logger.info(`Comic.search: ${results.length} results for "${keyword}" in ${duration}ms`);
      
      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] search() - Error: ${error.message}`);
      logger.error(`Comic.search error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Find multiple comics by their URL params (batch lookup)
   *
   * @param {Array<string>} params - Array of comic URL slugs
   * @returns {Promise<Array>} Array of comic objects
   */
  async findByParams(params = []) {
    if (!Array.isArray(params) || params.length === 0) {
      return [];
    }

    const startTime = Date.now();
    const cleanParams = [...new Set(params.map(p => String(p).toLowerCase().trim()).filter(Boolean))];
    if (cleanParams.length === 0) {
      return [];
    }

    try {
      const placeholders = cleanParams.map(() => '?').join(', ');
      const sql = `
        SELECT
          id,
          param,
          title,
          thumbnail,
          description,
          genres,
          latest_chapter,
          status,
          author,
          comic_type,
          source,
          updated_at
        FROM komik
        WHERE param IN (${placeholders})
      `;

      const results = await query(sql, cleanParams);
      const duration = Date.now() - startTime;
      logger.info(`[COMIC_MODEL] findByParams() - Found ${results.length}/${cleanParams.length} comics in ${duration}ms`);

      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
    } catch (error) {
      logger.error(`[COMIC_MODEL] findByParams() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Find featured comics ordered by chapter count and recency
   *
   * @param {number} limit - Maximum number of featured comics (default: 12)
   * @returns {Promise<Array>} Array of comic objects with chapter_count
   */
  async findFeatured(limit = 12) {
    const startTime = Date.now();
    logger.debug(`[COMIC_MODEL] findFeatured() - Fetching featured comics`, { limit });

    try {
      const sql = `
        SELECT
          k.id,
          k.param,
          k.title,
          k.thumbnail,
          k.description,
          k.genres,
          k.latest_chapter,
          k.status,
          k.author,
          k.comic_type,
          k.source,
          k.updated_at,
          COUNT(c.id) AS chapter_count
        FROM komik k
        LEFT JOIN chapter c ON c.komik_id = k.id
        GROUP BY k.id
        ORDER BY chapter_count DESC, k.updated_at DESC
        LIMIT ?
      `;

      const results = await query(sql, [limit]);
      const duration = Date.now() - startTime;
      logger.info(`[COMIC_MODEL] findFeatured() - Found ${results.length} comics in ${duration}ms`);

      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
    } catch (error) {
      logger.error(`[COMIC_MODEL] findFeatured() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Search and filter comics with pagination
   * 
   * Advanced search supporting:
   * - Title search (fuzzy/partial matching)
   * - Genre filtering
   * - Type filtering (manga/manhwa/manhua)
   * - Status filtering (ongoing/completed/hiatus)
   * - Sorting (latest/newest/title_asc/title_desc)
   * - Pagination
   * 
   * @param {Object} options - Search options
   * @param {string} options.keyword - Search keyword (optional)
   * @param {string} options.genre - Genre filter (optional)
   * @param {string} options.type - Comic type filter (optional)
   * @param {string} options.status - Comic status filter (optional)
   * @param {string} options.sort - Sort key (default: 'latest')
   * @param {number} options.limit - Results per page (default: 20)
   * @param {number} options.offset - Results to skip (default: 0)
   * @returns {Promise<Array>} Array of matching comics
   */
  async searchAndFilter({ keyword = '', genre = '', type = '', status = '', sort = 'latest', limit = 20, offset = 0 } = {}) {
    const startTime = Date.now();
    
    const SORT_MAP = {
      latest: 'updated_at DESC',
      newest: 'created_at DESC',
      title_asc: 'title ASC',
      title_desc: 'title DESC'
    };
    const orderBy = SORT_MAP[sort] || SORT_MAP.latest;
    
    logger.debug(`[COMIC_MODEL] searchAndFilter() - keyword: "${keyword}", genre: "${genre}", type: "${type}", status: "${status}", sort: "${sort}"`);
    logger.debug(`Comic.searchAndFilter: keyword="${keyword}", genre="${genre}", type="${type}", status="${status}", sort="${sort}", limit=${limit}`);
    
    try {
      // Build dynamic SQL query
      let sql = `
        SELECT 
          id, 
          param, 
          title, 
          thumbnail, 
          description, 
          genres, 
          latest_chapter, 
          status,
          author,
          comic_type,
          source,
          updated_at
        FROM komik
        WHERE 1=1
      `;
      
      const params = [];
      
      // Add title search condition
      if (keyword && keyword.trim()) {
        sql += ` AND title LIKE ?`;
        params.push(`%${keyword.trim()}%`);
      }
      
      // Add genre filter condition
      // Using JSON_CONTAINS for MySQL JSON field
      if (genre && genre.trim()) {
        sql += ` AND JSON_CONTAINS(genres, ?)`;
        params.push(JSON.stringify(genre.trim()));
      }
      
      // Add comic type filter condition (sargable; table uses utf8mb4_unicode_ci)
      if (type && type.trim()) {
        sql += ` AND comic_type = ?`;
        params.push(type.trim());
      }
      
      // Add status filter condition (sargable; table uses utf8mb4_unicode_ci)
      if (status && status.trim()) {
        sql += ` AND status = ?`;
        params.push(status.trim());
      }
      
      sql += ` ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
      params.push(limit, offset);
      
      const results = await query(sql, params);
      const duration = Date.now() - startTime;
      
      logger.debug(`[COMIC_MODEL] searchAndFilter() - Found ${results.length} results (${duration}ms)`);
      logger.info(`Comic.searchAndFilter: ${results.length} results in ${duration}ms`);
      
      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] searchAndFilter() - Error: ${error.message}`);
      logger.error(`Comic.searchAndFilter error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Count comics matching search/filter criteria
   * 
   * Used for pagination with search and filters.
   * 
   * @param {Object} options - Search options
   * @param {string} options.keyword - Search keyword (optional)
   * @param {string} options.genre - Genre filter (optional)
   * @param {string} options.type - Comic type filter (optional)
   * @param {string} options.status - Comic status filter (optional)
   * @returns {Promise<number>} Total matching comics count
   */
  async countSearchResults({ keyword = '', genre = '', type = '', status = '' } = {}) {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] countSearchResults() - keyword: "${keyword}", genre: "${genre}", type: "${type}", status: "${status}"`);
    logger.debug(`Comic.countSearchResults: keyword="${keyword}", genre="${genre}", type="${type}", status="${status}"`);
    
    try {
      let sql = `SELECT COUNT(*) as total FROM komik WHERE 1=1`;
      const params = [];
      
      // Add title search condition
      if (keyword && keyword.trim()) {
        sql += ` AND title LIKE ?`;
        params.push(`%${keyword.trim()}%`);
      }
      
      // Add genre filter condition
      if (genre && genre.trim()) {
        sql += ` AND JSON_CONTAINS(genres, ?)`;
        params.push(JSON.stringify(genre.trim()));
      }
      
      // Add comic type filter condition (sargable; table uses utf8mb4_unicode_ci)
      if (type && type.trim()) {
        sql += ` AND comic_type = ?`;
        params.push(type.trim());
      }
      
      // Add status filter condition (sargable; table uses utf8mb4_unicode_ci)
      if (status && status.trim()) {
        sql += ` AND status = ?`;
        params.push(status.trim());
      }
      
      const results = await query(sql, params);
      const duration = Date.now() - startTime;
      
      const total = results[0].total;
      logger.debug(`[COMIC_MODEL] countSearchResults() - Total: ${total} (${duration}ms)`);
      logger.info(`Comic.countSearchResults: ${total} results in ${duration}ms`);
      
      return total;
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] countSearchResults() - Error: ${error.message}`);
      logger.error(`Comic.countSearchResults error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Get all unique genres from database
   * 
   * Extracts and returns a list of all unique genres
   * across all comics for filter dropdown.
   * 
   * @returns {Promise<Array<string>>} Array of unique genre names
   */
  async getAllGenres() {
    const startTime = Date.now();
    
    logger.debug(`[COMIC_MODEL] getAllGenres() - Fetching unique genres`);
    logger.debug(`Comic.getAllGenres: fetching`);
    
    try {
      // Get all genres (JSON field)
      const sql = `SELECT DISTINCT genres FROM komik WHERE genres IS NOT NULL`;
      const results = await query(sql);
      const duration = Date.now() - startTime;
      
      // Extract and flatten all genres
      const genreSet = new Set();
      results.forEach(row => {
        const genres = ComicModel._parseGenres(row.genres);
        genres.forEach(genre => genreSet.add(genre));
      });
      
      const uniqueGenres = Array.from(genreSet).sort();
      
      logger.debug(`[COMIC_MODEL] getAllGenres() - Found ${uniqueGenres.length} unique genres (${duration}ms)`);
      logger.info(`Comic.getAllGenres: ${uniqueGenres.length} genres in ${duration}ms`);
      
      return uniqueGenres;
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] getAllGenres() - Error: ${error.message}`);
      logger.error(`Comic.getAllGenres error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Parse genres from JSON string to array
   * 
   * Handles various formats:
   * - JSON string: '["Action", "Adventure"]' -> ["Action", "Adventure"]
   * - Already array: returns as-is
   * - Null/undefined: returns empty array
   * 
   * @private
   * @param {any} genres - Genres data from database
   * @returns {Array<string>} Array of genre strings
   */
  _parseGenres(genres) {
    if (!genres) return [];
    
    // If already an array, return as-is (MySQL JSON type might auto-parse)
    if (Array.isArray(genres)) return genres;
    
    // If string, try to parse as JSON
    if (typeof genres === 'string') {
      try {
        return JSON.parse(genres);
      } catch (e) {
        // If parsing fails, return empty array
        logger.warn(`[COMIC_MODEL] Failed to parse genres: ${genres}`);
        return [];
      }
    }
    
    return [];
  }
};

module.exports = ComicModel;
