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

const { query, transaction } = require('../../config/mysql');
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
    
    logger.debug(`[COMIC_MODEL] search() - Searching for: "${keyword}"`, { limit });
    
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
      
      logger.info(`[COMIC_MODEL] search() - Found ${results.length} results for "${keyword}" (${duration}ms)`);
      
      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] search() - Error: ${error.message}`);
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
    
    logger.debug(`[COMIC_MODEL] searchAndFilter() - keyword: "${keyword}", genre: "${genre}", type: "${type}", status: "${status}", sort: "${sort}"`, { limit });
    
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
      
      logger.info(`[COMIC_MODEL] searchAndFilter() - Found ${results.length} results (${duration}ms)`);
      
      return results.map(comic => ({
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      }));
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] searchAndFilter() - Error: ${error.message}`);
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
      logger.info(`[COMIC_MODEL] countSearchResults() - Total: ${total} (${duration}ms)`);
      
      return total;
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] countSearchResults() - Error: ${error.message}`);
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
      
      logger.info(`[COMIC_MODEL] getAllGenres() - Found ${uniqueGenres.length} unique genres (${duration}ms)`);
      
      return uniqueGenres;
      
    } catch (error) {
      logger.error(`[COMIC_MODEL] getAllGenres() - Error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Find a comic by its URL param (slug) including admin/operational columns.
   *
   * @param {string} param
   * @returns {Promise<Object|null>}
   */
  async findByParamAdmin(param) {
    try {
      const sql = `
        SELECT
          id, param, title, thumbnail, description, synopsis,
          genres, latest_chapter, status, author, comic_type,
          source, source_id, last_scraped, created_at, updated_at
        FROM komik
        WHERE param = ?
        LIMIT 1
      `;
      const results = await query(sql, [param]);
      if (results.length === 0) return null;
      const comic = results[0];
      return {
        ...comic,
        genres: ComicModel._parseGenres(comic.genres)
      };
    } catch (error) {
      logger.error(`[COMIC_MODEL] findByParamAdmin() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * List comics for admin panel with search, source/status/type filters,
   * sorting, pagination, and chapter counts.
   *
   * @param {Object} options
   * @returns {Promise<Array>}
   */
  async findAllAdmin({ keyword = '', source = '', status = '', type = '', sort = 'updated', limit = 20, offset = 0 } = {}) {
    const SORT_MAP = {
      updated: 'k.updated_at DESC',
      latest: 'k.created_at DESC',
      title_asc: 'k.title ASC',
      title_desc: 'k.title DESC'
    };
    const orderBy = SORT_MAP[sort] || SORT_MAP.updated;

    try {
      let sql = `
        SELECT
          k.id, k.param, k.title, k.thumbnail, k.latest_chapter,
          k.status, k.author, k.comic_type, k.source, k.source_id,
          k.last_scraped, k.created_at, k.updated_at,
          (SELECT COUNT(*) FROM chapter c WHERE c.komik_id = k.id) AS chapter_count
        FROM komik k
        WHERE 1=1
      `;
      const params = [];

      if (keyword && String(keyword).trim()) {
        const kw = `%${String(keyword).trim()}%`;
        sql += ` AND (k.title LIKE ? OR k.param LIKE ?)`;
        params.push(kw, kw);
      }

      const normalizedSource = String(source || '').trim().toLowerCase();
      if (normalizedSource === 'komiku' || normalizedSource === 'shinigami') {
        sql += ` AND k.source = ?`;
        params.push(normalizedSource);
      }

      if (status && String(status).trim()) {
        sql += ` AND k.status = ?`;
        params.push(String(status).trim());
      }

      if (type && String(type).trim()) {
        sql += ` AND k.comic_type = ?`;
        params.push(String(type).trim());
      }

      sql += ` ORDER BY ${orderBy} LIMIT ? OFFSET ?`;
      params.push(limit, offset);

      return await query(sql, params);
    } catch (error) {
      logger.error(`[COMIC_MODEL] findAllAdmin() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Count comics matching admin list filters.
   *
   * @param {Object} options
   * @returns {Promise<number>}
   */
  async countAdmin({ keyword = '', source = '', status = '', type = '' } = {}) {
    try {
      let sql = `SELECT COUNT(*) AS total FROM komik k WHERE 1=1`;
      const params = [];

      if (keyword && String(keyword).trim()) {
        const kw = `%${String(keyword).trim()}%`;
        sql += ` AND (k.title LIKE ? OR k.param LIKE ?)`;
        params.push(kw, kw);
      }

      const normalizedSource = String(source || '').trim().toLowerCase();
      if (normalizedSource === 'komiku' || normalizedSource === 'shinigami') {
        sql += ` AND k.source = ?`;
        params.push(normalizedSource);
      }

      if (status && String(status).trim()) {
        sql += ` AND k.status = ?`;
        params.push(String(status).trim());
      }

      if (type && String(type).trim()) {
        sql += ` AND k.comic_type = ?`;
        params.push(String(type).trim());
      }

      const results = await query(sql, params);
      return Number(results[0]?.total || 0);
    } catch (error) {
      logger.error(`[COMIC_MODEL] countAdmin() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Get comic counts grouped by primary provider source.
   *
   * @returns {Promise<{komiku: number, shinigami: number, total: number, bySource: Object}>}
   */
  async getSourceBreakdown() {
    try {
      const sql = `
        SELECT COALESCE(NULLIF(TRIM(source), ''), 'komiku') AS source, COUNT(*) AS count
        FROM komik
        GROUP BY COALESCE(NULLIF(TRIM(source), ''), 'komiku')
      `;
      const results = await query(sql);
      const bySource = { komiku: 0, shinigami: 0 };
      let total = 0;

      for (const row of results) {
        const key = String(row.source || 'komiku').trim().toLowerCase();
        const cnt = Number(row.count || 0);
        bySource[key] = (bySource[key] || 0) + cnt;
        total += cnt;
      }

      return {
        komiku: bySource.komiku || 0,
        shinigami: bySource.shinigami || 0,
        total,
        bySource
      };
    } catch (error) {
      logger.error(`[COMIC_MODEL] getSourceBreakdown() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Get all provider mappings linked to one comic ID.
   * Gracefully returns [] if komik_source table is not yet migrated.
   *
   * @param {number} komikId
   * @returns {Promise<Array>}
   */
  async getSourcesByComicId(komikId) {
    if (!komikId) return [];
    try {
      const sql = `
        SELECT id, komik_id, source, source_id, source_url, is_primary, last_synced_at, created_at, updated_at
        FROM komik_source
        WHERE komik_id = ?
        ORDER BY is_primary DESC, id ASC
      `;
      return await query(sql, [komikId]);
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') {
        return [];
      }
      logger.error(`[COMIC_MODEL] getSourcesByComicId() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Batch fetch provider mappings for multiple comic IDs.
   * Returns Map<number, Array>. Gracefully returns empty Map if unmigrated.
   *
   * @param {Array<number>} komikIds
   * @returns {Promise<Map<number, Array>>}
   */
  async getSourcesByComicIds(komikIds = []) {
    const map = new Map();
    const cleanIds = [...new Set((Array.isArray(komikIds) ? komikIds : []).map(id => Number(id)).filter(id => Number.isInteger(id) && id > 0))];
    if (cleanIds.length === 0) return map;

    try {
      const placeholders = cleanIds.map(() => '?').join(', ');
      const sql = `
        SELECT id, komik_id, source, source_id, source_url, is_primary, last_synced_at, created_at, updated_at
        FROM komik_source
        WHERE komik_id IN (${placeholders})
        ORDER BY is_primary DESC, id ASC
      `;
      const rows = await query(sql, cleanIds);
      for (const row of rows) {
        const key = Number(row.komik_id);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(row);
      }
      return map;
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') {
        return map;
      }
      logger.error(`[COMIC_MODEL] getSourcesByComicIds() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Link or update a provider mapping for a comic in komik_source.
   * Throws an error with code CONFLICT_SOURCE_ID if (source, sourceId) already
   * belongs to a different comic.
   *
   * @param {number} komikId
   * @param {Object} mapping
   * @returns {Promise<Array>}
   */
  async linkSource(komikId, { source, sourceId, sourceUrl = null, isPrimary = false } = {}) {
    const cleanSource = String(source || '').trim().toLowerCase();
    const cleanSourceId = String(sourceId || '').trim();

    if (!komikId || !cleanSource || !cleanSourceId) {
      throw new Error('komikId, source, and sourceId are required to link a source');
    }

    try {
      const existing = await query(
        'SELECT komik_id FROM komik_source WHERE source = ? AND source_id = ? LIMIT 1',
        [cleanSource, cleanSourceId]
      );
      if (existing.length > 0 && Number(existing[0].komik_id) !== Number(komikId)) {
        const conflictErr = new Error(`Provider sourceId "${cleanSourceId}" (${cleanSource}) is already linked to another comic`);
        conflictErr.code = 'CONFLICT_SOURCE_ID';
        throw conflictErr;
      }

      const sql = `
        INSERT INTO komik_source (komik_id, source, source_id, source_url, is_primary, last_synced_at)
        VALUES (?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          source_id = VALUES(source_id),
          source_url = COALESCE(VALUES(source_url), source_url),
          is_primary = GREATEST(is_primary, VALUES(is_primary)),
          last_synced_at = NOW()
      `;
      await query(sql, [komikId, cleanSource, cleanSourceId, sourceUrl || null, isPrimary ? 1 : 0]);
      return await ComicModel.getSourcesByComicId(komikId);
    } catch (error) {
      logger.error(`[COMIC_MODEL] linkSource() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Unlink a secondary provider mapping from a comic.
   * Refuses deleting a primary source (is_primary = 1).
   *
   * @param {number} komikId
   * @param {string} source
   * @returns {Promise<{deleted: boolean, reason?: string}>}
   */
  async unlinkSource(komikId, source) {
    const cleanSource = String(source || '').trim().toLowerCase();
    try {
      const rows = await query(
        'SELECT id, is_primary FROM komik_source WHERE komik_id = ? AND source = ? LIMIT 1',
        [komikId, cleanSource]
      );
      if (rows.length === 0) {
        return { deleted: false, reason: 'not_found' };
      }
      if (Number(rows[0].is_primary) === 1) {
        return { deleted: false, reason: 'is_primary' };
      }

      await query(
        'DELETE FROM komik_source WHERE komik_id = ? AND source = ?',
        [komikId, cleanSource]
      );
      return { deleted: true };
    } catch (error) {
      logger.error(`[COMIC_MODEL] unlinkSource() - Error: ${error.message}`);
      throw error;
    }
  },

  /**
   * Update strictly allowlisted editable comic fields without touching
   * id, param, source, or source_id.
   *
   * @param {string} param
   * @param {Object} updates
   * @returns {Promise<{affectedRows: number, changedFields: string[]}>}
   */
  async updateFields(param, updates = {}) {
    const ALLOWED_COLUMNS = [
      'title',
      'thumbnail',
      'description',
      'synopsis',
      'genres',
      'status',
      'author',
      'comic_type',
      'latest_chapter'
    ];

    const clauses = [];
    const params = [];
    const changedFields = [];

    for (const col of ALLOWED_COLUMNS) {
      if (!Object.prototype.hasOwnProperty.call(updates, col)) continue;
      let val = updates[col];
      if (col === 'genres' && Array.isArray(val)) {
        val = JSON.stringify(val);
      }
      clauses.push(`${col} = ?`);
      params.push(val);
      changedFields.push(col);
    }

    if (clauses.length === 0) {
      return { affectedRows: 0, changedFields: [] };
    }

    try {
      params.push(param);
      const sql = `UPDATE komik SET ${clauses.join(', ')}, updated_at = NOW() WHERE param = ?`;
      const result = await query(sql, params);
      return {
        affectedRows: result?.affectedRows || 0,
        changedFields
      };
    } catch (error) {
      logger.error(`[COMIC_MODEL] updateFields() - Error: ${error.message}`);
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
