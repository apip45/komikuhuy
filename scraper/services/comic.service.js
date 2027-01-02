/**
 * ===========================================
 * AF-Komik Scraper - Comic Service
 * ===========================================
 * 
 * Database operations for the 'komik' table.
 * Handles insert, update, and lookup operations.
 * 
 * Table Schema:
 * - id: INT (Primary Key, Auto Increment)
 * - param: VARCHAR (Unique URL slug)
 * - title: VARCHAR
 * - thumbnail: VARCHAR (Image URL)
 * - description: TEXT
 * - synopsis: TEXT
 * - genres: JSON
 * - latest_chapter: VARCHAR
 * - created_at: TIMESTAMP
 * - updated_at: TIMESTAMP
 */

const db = require('../config/db');
const logger = require('../config/logger');
const { extractChapterNumber } = require('./chapter.service');

const isEmptyField = (value) => value === null || value === undefined || String(value).trim() === '';

const parseGenres = (raw) => {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }
  return [];
};

const compareChapterLabels = (candidate, current) => {
  if (isEmptyField(candidate)) return -1;
  if (isEmptyField(current)) return 1;

  const candNum = extractChapterNumber(String(candidate));
  const currNum = extractChapterNumber(String(current));

  if (candNum !== null && currNum !== null) {
    if (candNum > currNum) return 1;
    if (candNum < currNum) return -1;
    return 0;
  }

  if (candNum !== null && currNum === null) {
    return 1;
  }

  return 0;
};

/**
 * Comic service with database operations
 */
const ComicService = {
  
  /**
   * Get a comic by its URL param (slug)
   * 
   * @param {string} param - Comic URL slug
   * @returns {Promise<Object|null>} Comic data or null
   */
  async getByParam(param) {
    try {
      const sql = `
        SELECT id, param, title, thumbnail, description, synopsis, 
               genres, latest_chapter, status, author, comic_type, 
               source, source_id, last_scraped, created_at, updated_at
        FROM komik 
        WHERE param = ?
      `;
      const results = await db.query(sql, [param]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ComicService.getByParam failed: ${error.message}`, { param });
      throw error;
    }
  },

  /**
   * Get a comic by its external source and source_id
   *
   * @param {string} source - Scraper source name (e.g., 'shinigami')
   * @param {string} sourceId - External comic ID (e.g., UUID)
   * @returns {Promise<Object|null>} Comic data or null
   */
  async getBySourceId(source, sourceId) {
    if (!source || !sourceId) return null;
    try {
      const sql = `
        SELECT id, param, title, thumbnail, description, synopsis,
               genres, latest_chapter, status, author, comic_type,
               source, source_id, last_scraped, created_at, updated_at
        FROM komik
        WHERE source = ? AND source_id = ?
        LIMIT 1
      `;
      const results = await db.query(sql, [source, String(sourceId)]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ComicService.getBySourceId failed: ${error.message}`, { source, sourceId });
      throw error;
    }
  },

  /**
   * Link a comic row to a provider in komik_source (idempotent).
   * Gracefully skips if the komik_source table is not migrated yet.
   *
   * @param {number} komikId
   * @param {Object} meta
   * @param {string} meta.source
   * @param {string} meta.sourceId
   * @param {string|null} [meta.sourceUrl=null]
   * @param {boolean} [meta.isPrimary=false]
   * @returns {Promise<{linked: boolean, reason?: string}>}
   */
  async linkSource(komikId, { source, sourceId, sourceUrl = null, isPrimary = false } = {}) {
    if (!komikId || !source) {
      return { linked: false, reason: 'missing_args' };
    }
    const cleanSource = String(source).trim().toLowerCase();
    const cleanSourceId = (sourceId !== null && sourceId !== undefined && String(sourceId).trim() !== '')
      ? String(sourceId).trim()
      : null;

    if (!cleanSourceId) {
      return { linked: false, reason: 'missing_source_id' };
    }

    try {
      const sql = `
        INSERT INTO komik_source (komik_id, source, source_id, source_url, is_primary, last_synced_at)
        VALUES (?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          source_id = VALUES(source_id),
          source_url = COALESCE(VALUES(source_url), source_url),
          is_primary = GREATEST(is_primary, VALUES(is_primary)),
          last_synced_at = NOW()
      `;
      await db.insert(sql, [
        komikId,
        cleanSource,
        cleanSourceId,
        sourceUrl || null,
        isPrimary ? 1 : 0
      ]);
      return { linked: true };
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE' || error.code === 'ER_DUP_ENTRY') {
        logger.debug(`ComicService.linkSource skipped (${error.code}) for comic ${komikId} [${cleanSource}]`);
        return { linked: false, reason: error.code };
      }
      logger.error(`ComicService.linkSource failed: ${error.message}`, { komikId, source: cleanSource, sourceId: cleanSourceId });
      throw error;
    }
  },

  /**
   * Atomically switch the primary provider of an existing comic without
   * altering komik.id or komik.param (preserves cross-DB references).
   *
   * @param {number} komikId
   * @param {Object} target
   * @param {string} target.source
   * @param {string} target.sourceId
   * @param {string|null} [target.sourceUrl=null]
   * @returns {Promise<{switched: boolean, komikId: number, source: string, sourceId: string}>}
   */
  async switchPrimarySource(komikId, { source, sourceId, sourceUrl = null } = {}) {
    if (!komikId) {
      throw new Error('komikId is required for switchPrimarySource');
    }
    const cleanSource = String(source || '').trim().toLowerCase();
    const cleanSourceId = (sourceId !== null && sourceId !== undefined)
      ? String(sourceId).trim()
      : '';

    if (!cleanSource) {
      throw new Error('source is required for switchPrimarySource');
    }
    if (!cleanSourceId) {
      throw new Error('sourceId is required for switchPrimarySource');
    }

    try {
      await db.transaction(async (connection) => {
        await connection.execute(
          'UPDATE komik SET source = ?, source_id = ?, updated_at = NOW() WHERE id = ?',
          [cleanSource, cleanSourceId, komikId]
        );

        try {
          await connection.execute(
            'UPDATE komik_source SET is_primary = 0 WHERE komik_id = ?',
            [komikId]
          );
          await connection.execute(
            `INSERT INTO komik_source (komik_id, source, source_id, source_url, is_primary, last_synced_at)
             VALUES (?, ?, ?, ?, 1, NOW())
             ON DUPLICATE KEY UPDATE
               source_id = VALUES(source_id),
               source_url = COALESCE(VALUES(source_url), source_url),
               is_primary = 1,
               last_synced_at = NOW()`,
            [komikId, cleanSource, cleanSourceId, sourceUrl || null]
          );
        } catch (err) {
          if (err.code !== 'ER_NO_SUCH_TABLE') {
            throw err;
          }
          logger.debug(`ComicService.switchPrimarySource skipped komik_source update (ER_NO_SUCH_TABLE) for comic ${komikId}`);
        }
      });

      logger.info(`Switched primary source for comic ID ${komikId} to ${cleanSource} (${cleanSourceId})`);
      return {
        switched: true,
        komikId,
        source: cleanSource,
        sourceId: cleanSourceId
      };
    } catch (error) {
      logger.error(`ComicService.switchPrimarySource failed: ${error.message}`, {
        komikId,
        source: cleanSource,
        sourceId: cleanSourceId
      });
      throw error;
    }
  },

  /**
   * Get all provider mappings linked to a comic ID.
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
      return await db.query(sql, [komikId]);
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') {
        return [];
      }
      logger.error(`ComicService.getSourcesByComicId failed: ${error.message}`, { komikId });
      throw error;
    }
  },

  /**
   * Get a comic by provider mapping in komik_source.
   *
   * @param {string} source
   * @param {string} sourceId
   * @returns {Promise<Object|null>}
   */
  async getByKomikSource(source, sourceId) {
    if (!source || !sourceId) return null;
    const cleanSource = String(source).trim().toLowerCase();
    const cleanSourceId = String(sourceId).trim();
    try {
      const sql = `
        SELECT k.id, k.param, k.title, k.thumbnail, k.description, k.synopsis,
               k.genres, k.latest_chapter, k.status, k.author, k.comic_type,
               k.source, k.source_id, k.last_scraped, k.created_at, k.updated_at,
               ks.is_primary AS matched_is_primary,
               ks.source_url AS matched_source_url
        FROM komik_source ks
        INNER JOIN komik k ON k.id = ks.komik_id
        WHERE ks.source = ? AND ks.source_id = ?
        LIMIT 1
      `;
      const results = await db.query(sql, [cleanSource, cleanSourceId]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      if (error.code === 'ER_NO_SUCH_TABLE') {
        return null;
      }
      logger.error(`ComicService.getByKomikSource failed: ${error.message}`, { source: cleanSource, sourceId: cleanSourceId });
      throw error;
    }
  },

  /**
   * Find an existing comic across providers using:
   * 1. komik_source (source, sourceId)
   * 2. komik (source, source_id)
   * 3. exact slug match komik.param
   *
   * @param {Object} lookup
   * @param {string} [lookup.source='komiku']
   * @param {string|null} [lookup.sourceId=null]
   * @param {string|null} [lookup.param=null]
   * @returns {Promise<{comic: Object, isPrimary: boolean, matchedBy: string}|null>}
   */
  async findExistingAcrossProviders({ source = 'komiku', sourceId = null, param = null } = {}) {
    const cleanSource = String(source || 'komiku').trim().toLowerCase();
    const cleanSourceId = (sourceId !== null && sourceId !== undefined && String(sourceId).trim() !== '')
      ? String(sourceId).trim()
      : null;
    const cleanParam = param ? String(param).trim().toLowerCase() : null;

    if (cleanSourceId) {
      const viaMapping = await this.getByKomikSource(cleanSource, cleanSourceId);
      if (viaMapping) {
        const isPrimary = viaMapping.matched_is_primary === 1
          || (viaMapping.source || 'komiku').toLowerCase() === cleanSource;
        return { comic: viaMapping, isPrimary, matchedBy: 'komik_source' };
      }

      const viaComicSource = await this.getBySourceId(cleanSource, cleanSourceId);
      if (viaComicSource) {
        return { comic: viaComicSource, isPrimary: true, matchedBy: 'source_id' };
      }
    }

    if (cleanParam) {
      const viaParam = await this.getByParam(cleanParam);
      if (viaParam) {
        const isPrimary = (viaParam.source || 'komiku').toLowerCase() === cleanSource;
        return { comic: viaParam, isPrimary, matchedBy: 'param' };
      }
    }

    return null;
  },

  /**
   * Resolve a collision-free URL param (slug) for a comic.
   * Avoids overwriting a comic belonging to a different source.
   *
   * @param {string} preferredParam - Desired URL slug
   * @param {string} [source='komiku'] - Scraper source
   * @param {string|null} [sourceId=null] - External comic ID
   * @returns {Promise<string>}
   */
  async resolveUniqueParam(preferredParam, source = 'komiku', sourceId = null) {
    const cleanSource = String(source || 'komiku').trim().toLowerCase();
    const base = String(preferredParam || 'comic').trim().toLowerCase().slice(0, 255) || 'comic';

    const matchesSelf = (row) => {
      if (!row) return false;
      const rowSource = row.source || 'komiku';
      return rowSource === cleanSource && sourceId !== null && String(row.source_id) === String(sourceId);
    };

    const existingBase = await this.getByParam(base);
    if (!existingBase || matchesSelf(existingBase)) {
      return base;
    }

    const withSource = `${base.slice(0, Math.max(1, 255 - cleanSource.length - 1))}-${cleanSource}`;
    const existingWithSource = await this.getByParam(withSource);
    if (!existingWithSource || matchesSelf(existingWithSource)) {
      return withSource;
    }

    const shortId = String(sourceId || Date.now()).replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase() || 'ext';
    const maxBaseLen = Math.max(1, 255 - cleanSource.length - shortId.length - 2);
    return `${base.slice(0, maxBaseLen)}-${cleanSource}-${shortId}`;
  },
  
  /**
   * Get a comic by its ID
   * 
   * @param {number} id - Comic ID
   * @returns {Promise<Object|null>} Comic data or null
   */
  async getById(id) {
    try {
      const sql = `
        SELECT id, param, title, thumbnail, description, synopsis, 
               genres, latest_chapter, status, author, comic_type,
               source, source_id, last_scraped, created_at, updated_at
        FROM komik 
        WHERE id = ?
      `;
      const results = await db.query(sql, [id]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ComicService.getById failed: ${error.message}`, { id });
      throw error;
    }
  },
  
  /**
   * Check if a comic exists by param
   * 
   * @param {string} param - Comic URL slug
   * @returns {Promise<boolean>} True if exists
   */
  async exists(param) {
    try {
      const sql = 'SELECT id FROM komik WHERE param = ?';
      const results = await db.query(sql, [param]);
      return results.length > 0;
    } catch (error) {
      logger.error(`ComicService.exists failed: ${error.message}`, { param });
      throw error;
    }
  },
  
  /**
   * Insert a new comic
   * 
   * @param {Object} comic - Comic data
   * @param {string} comic.param - URL slug
   * @param {string} comic.title - Comic title
   * @param {string} comic.thumbnail - Cover image URL
   * @param {string} comic.description - Short description
   * @param {string} comic.synopsis - Full synopsis
   * @param {string|Array} comic.genres - Genres (string or array)
   * @param {string} comic.latestChapter - Latest chapter label
   * @returns {Promise<Object>} Insert result with insertId
   */
  async insert(comic) {
    let param = comic.param;
    try {
      const source = String(comic.source || 'komiku').trim().toLowerCase();
      const sourceId = comic.sourceId || comic.source_id || null;
      param = comic.param;

      // Convert genres array to JSON string if needed
      const genresJson = Array.isArray(comic.genres) 
        ? JSON.stringify(comic.genres) 
        : comic.genres || '[]';
      
      const sql = `
        INSERT INTO komik (param, title, thumbnail, description, synopsis, genres, 
                           latest_chapter, status, author, comic_type, source, source_id, last_scraped)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
      `;
      
      const result = await db.insert(sql, [
        param,
        comic.title,
        comic.thumbnail || null,
        comic.description || null,
        comic.synopsis || null,
        genresJson,
        comic.latestChapter || null,
        comic.status || 'Ongoing',
        comic.author || null,
        comic.comicType || 'Manga',
        source,
        sourceId
      ]);

      if (result.insertId) {
        await this.linkSource(result.insertId, {
          source,
          sourceId: sourceId || param,
          sourceUrl: comic.url || null,
          isPrimary: true
        });
      }
      
      logger.info(`Comic inserted: ${param} [${source}] (ID: ${result.insertId})`);
      return { ...result, param };
      
    } catch (error) {
      // Handle duplicate entry error
      if (error.code === 'ER_DUP_ENTRY') {
        logger.warn(`Comic already exists: ${param}`);
        return { insertId: null, duplicate: true, param };
      }
      logger.error(`ComicService.insert failed: ${error.message}`, { param: comic.param });
      throw error;
    }
  },
  
  /**
   * Update an existing comic
   * 
   * @param {string} param - Comic URL slug
   * @param {Object} updates - Fields to update
   * @returns {Promise<Object>} Update result
   */
  async update(param, updates) {
    try {
      const fields = [];
      const values = [];
      
      // Build dynamic update query
      if (updates.title !== undefined) {
        fields.push('title = ?');
        values.push(updates.title);
      }
      if (updates.thumbnail !== undefined) {
        fields.push('thumbnail = ?');
        values.push(updates.thumbnail);
      }
      if (updates.description !== undefined) {
        fields.push('description = ?');
        values.push(updates.description);
      }
      if (updates.synopsis !== undefined) {
        fields.push('synopsis = ?');
        values.push(updates.synopsis);
      }
      if (updates.genres !== undefined) {
        fields.push('genres = ?');
        const genresJson = Array.isArray(updates.genres) 
          ? JSON.stringify(updates.genres) 
          : updates.genres;
        values.push(genresJson);
      }
      if (updates.latestChapter !== undefined) {
        fields.push('latest_chapter = ?');
        values.push(updates.latestChapter);
      }
      if (updates.status !== undefined) {
        fields.push('status = ?');
        values.push(updates.status);
      }
      if (updates.author !== undefined) {
        fields.push('author = ?');
        values.push(updates.author);
      }
      if (updates.comicType !== undefined) {
        fields.push('comic_type = ?');
        values.push(updates.comicType);
      }
      if (updates.source !== undefined) {
        fields.push('source = ?');
        values.push(updates.source);
      }
      if (updates.sourceId !== undefined || updates.source_id !== undefined) {
        fields.push('source_id = ?');
        values.push(updates.sourceId !== undefined ? updates.sourceId : updates.source_id);
      }
      if (updates.markScraped) {
        fields.push('last_scraped = NOW()');
      }
      
      // Always update updated_at
      fields.push('updated_at = NOW()');
      
      if (fields.length === 1) {
        // Only updated_at, nothing to update
        return { affectedRows: 0 };
      }
      
      values.push(param);
      
      const sql = `UPDATE komik SET ${fields.join(', ')} WHERE param = ?`;
      const result = await db.insert(sql, values);
      
      if (result.affectedRows > 0) {
        logger.info(`Comic updated: ${param}`);
      }
      
      return result;
      
    } catch (error) {
      logger.error(`ComicService.update failed: ${error.message}`, { param });
      throw error;
    }
  },
  
  /**
   * Insert or update a comic (upsert) with cross-provider unification.
   * Primary provider stays fixed to the first provider that inserted the comic;
   * secondary providers link via komik_source and only fill empty metadata / advance latest_chapter.
   * 
   * @param {Object} comic - Comic data
   * @returns {Promise<Object>} Result with action taken
   */
  async upsert(comic) {
    try {
      const source = String(comic.source || 'komiku').trim().toLowerCase();
      const sourceId = comic.sourceId || comic.source_id || null;

      const found = await this.findExistingAcrossProviders({
        source,
        sourceId,
        param: comic.param
      });

      if (found) {
        const updateResult = await this.smartUpdate(
          found.comic,
          { ...comic, source, sourceId },
          {
            isPrimary: found.isPrimary,
            source,
            sourceId,
            sourceUrl: comic.url || null
          }
        );

        return {
          action: updateResult.updated ? 'updated' : 'unchanged',
          id: found.comic.id,
          param: found.comic.param,
          isPrimary: found.isPrimary,
          changes: updateResult.changes
        };
      }

      const result = await this.insert({ ...comic, source, sourceId });
      if (result.duplicate || !result.insertId) {
        const recovered = await this.findExistingAcrossProviders({
          source,
          sourceId,
          param: result.param || comic.param
        });
        if (recovered) {
          await this.linkSource(recovered.comic.id, {
            source,
            sourceId: sourceId || recovered.comic.param,
            sourceUrl: comic.url || null,
            isPrimary: recovered.isPrimary
          });
          logger.debug(`Recovered concurrently inserted comic: ${recovered.comic.param} (ID: ${recovered.comic.id})`);
          return {
            action: 'unchanged',
            id: recovered.comic.id,
            param: recovered.comic.param,
            isPrimary: recovered.isPrimary,
            duplicateRecovered: true
          };
        }
      }

      return {
        action: 'inserted',
        id: result.insertId,
        param: result.param || comic.param,
        isPrimary: true
      };
      
    } catch (error) {
      logger.error(`ComicService.upsert failed: ${error.message}`, { param: comic.param });
      throw error;
    }
  },

  /**
   * Advance latest_chapter only if the candidate label is strictly higher numerically
   * (or when current latest_chapter is empty).
   *
   * @param {number|null} comicId
   * @param {string|null} comicParam
   * @param {string} candidateLabel
   * @returns {Promise<{updated: boolean, latestChapter?: string}>}
   */
  async updateLatestChapterIfHigher(comicId, comicParam, candidateLabel) {
    if (isEmptyField(candidateLabel) || (!comicId && !comicParam)) {
      return { updated: false };
    }

    const existing = comicId
      ? await this.getById(comicId)
      : await this.getByParam(comicParam);

    if (!existing) {
      return { updated: false };
    }

    if (compareChapterLabels(candidateLabel, existing.latest_chapter) > 0) {
      await this.update(existing.param, { latestChapter: candidateLabel });
      return { updated: true, latestChapter: candidateLabel };
    }

    return { updated: false, latestChapter: existing.latest_chapter };
  },
  
  /**
   * Get all comic params (for checking existing comics)
   * 
   * @returns {Promise<Set<string>>} Set of all comic params
   */
  async getAllParams() {
    try {
      const sql = 'SELECT param FROM komik';
      const results = await db.query(sql);
      return new Set(results.map(r => r.param));
    } catch (error) {
      logger.error(`ComicService.getAllParams failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get total comic count
   * 
   * @returns {Promise<number>} Total count
   */
  async count() {
    try {
      const sql = 'SELECT COUNT(*) as count FROM komik';
      const results = await db.query(sql);
      return results[0].count;
    } catch (error) {
      logger.error(`ComicService.count failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get comics updated within a time range
   * 
   * @param {Date} since - Start date
   * @returns {Promise<Array>} List of recently updated comics
   */
  async getRecentlyUpdated(since) {
    try {
      const sql = `
        SELECT id, param, title, latest_chapter, updated_at
        FROM komik
        WHERE updated_at >= ?
        ORDER BY updated_at DESC
      `;
      return await db.query(sql, [since]);
    } catch (error) {
      logger.error(`ComicService.getRecentlyUpdated failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get ongoing comics that need to be checked for updates
   * Prioritizes comics that haven't been scraped recently
   * 
   * @param {number} limit - Maximum number to return
   * @param {number} hoursOld - Consider comics not scraped in this many hours
   * @returns {Promise<Array>} List of comics needing update
   */
  async getOngoingNeedingUpdate(limit = 50, hoursOld = 24, source = null) {
    try {
      const params = [hoursOld];
      let sourceFilter = '';
      if (source) {
        sourceFilter = 'AND source = ?';
        params.push(source);
      }
      params.push(limit);

      const sql = `
        SELECT id, param, title, latest_chapter, status, source, source_id, last_scraped, updated_at
        FROM komik
        WHERE (status = 'Ongoing' OR status IS NULL)
          AND (last_scraped IS NULL OR last_scraped < NOW() - INTERVAL ? HOUR)
          ${sourceFilter}
        ORDER BY 
          CASE WHEN last_scraped IS NULL THEN 0 ELSE 1 END,
          last_scraped ASC
        LIMIT ?
      `;
      return await db.query(sql, params);
    } catch (error) {
      logger.error(`ComicService.getOngoingNeedingUpdate failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Smart update - compares and only updates changed fields.
   * Respects primary vs secondary provider ownership:
   * - Primary: updates changed fields (never downgrades latest_chapter numerically)
   * - Secondary: never touches komik.source/source_id, only fills empty metadata
   *   and advances latest_chapter if strictly higher.
   * 
   * @param {Object} existing - Existing comic from database
   * @param {Object} scraped - Freshly scraped comic data
   * @param {Object} [opts={}] - Ownership & mapping options
   * @returns {Promise<Object>} Result with changed fields
   */
  async smartUpdate(existing, scraped, opts = {}) {
    try {
      const existingSource = String(existing.source || 'komiku').trim().toLowerCase();
      const incomingSource = String(scraped.source || opts.source || existingSource).trim().toLowerCase();
      const incomingSourceId = scraped.sourceId
        || scraped.source_id
        || opts.sourceId
        || (incomingSource === existingSource ? existing.source_id : null)
        || existing.param;
      const isPrimary = opts.isPrimary !== undefined
        ? Boolean(opts.isPrimary)
        : (existingSource === incomingSource);

      await this.linkSource(existing.id, {
        source: incomingSource,
        sourceId: incomingSourceId,
        sourceUrl: scraped.url || opts.sourceUrl || null,
        isPrimary
      });

      const changes = {};
      let hasChanges = false;
      const existingGenres = parseGenres(existing.genres);
      const scrapedGenres = parseGenres(scraped.genres);

      if (isPrimary) {
        if (scraped.title && scraped.title !== existing.title) {
          changes.title = scraped.title;
          hasChanges = true;
        }
        if (scraped.thumbnail && scraped.thumbnail !== existing.thumbnail) {
          changes.thumbnail = scraped.thumbnail;
          hasChanges = true;
        }
        if (scraped.description && scraped.description !== existing.description) {
          changes.description = scraped.description;
          hasChanges = true;
        }
        if (scraped.synopsis && scraped.synopsis !== existing.synopsis) {
          changes.synopsis = scraped.synopsis;
          hasChanges = true;
        }
        if (
          scraped.latestChapter
          && scraped.latestChapter !== existing.latest_chapter
          && compareChapterLabels(scraped.latestChapter, existing.latest_chapter) >= 0
        ) {
          changes.latestChapter = scraped.latestChapter;
          hasChanges = true;
        }
        if (scraped.status && scraped.status !== existing.status) {
          changes.status = scraped.status;
          hasChanges = true;
        }
        if (scraped.author && scraped.author !== existing.author) {
          changes.author = scraped.author;
          hasChanges = true;
        }
        if (scraped.comicType && scraped.comicType !== existing.comic_type) {
          changes.comicType = scraped.comicType;
          hasChanges = true;
        }
        if (incomingSourceId && incomingSource === existingSource && incomingSourceId !== existing.source_id) {
          changes.sourceId = incomingSourceId;
          hasChanges = true;
        }

        if (JSON.stringify([...existingGenres].sort()) !== JSON.stringify([...scrapedGenres].sort())) {
          changes.genres = scrapedGenres;
          hasChanges = true;
        }

        changes.markScraped = true;

        if (hasChanges) {
          await this.update(existing.param, changes);
          const changedKeys = Object.keys(changes).filter(k => k !== 'markScraped');
          logger.info(`Smart update for ${existing.param}: ${changedKeys.join(', ')}`);
          return { updated: true, changes: changedKeys, isPrimary: true };
        }

        await this.update(existing.param, { markScraped: true });
        return { updated: false, changes: [], isPrimary: true };
      }

      // Secondary provider: never touch komik.source/source_id; fill empty metadata only
      if (isEmptyField(existing.thumbnail) && !isEmptyField(scraped.thumbnail)) {
        changes.thumbnail = scraped.thumbnail;
        hasChanges = true;
      }
      if (isEmptyField(existing.description) && !isEmptyField(scraped.description)) {
        changes.description = scraped.description;
        hasChanges = true;
      }
      if (isEmptyField(existing.synopsis) && !isEmptyField(scraped.synopsis)) {
        changes.synopsis = scraped.synopsis;
        hasChanges = true;
      }
      if (isEmptyField(existing.author) && !isEmptyField(scraped.author)) {
        changes.author = scraped.author;
        hasChanges = true;
      }
      if (existingGenres.length === 0 && scrapedGenres.length > 0) {
        changes.genres = scrapedGenres;
        hasChanges = true;
      }
      if (
        !isEmptyField(scraped.latestChapter)
        && compareChapterLabels(scraped.latestChapter, existing.latest_chapter) > 0
      ) {
        changes.latestChapter = scraped.latestChapter;
        hasChanges = true;
      }

      if (hasChanges) {
        await this.update(existing.param, changes);
        const changedKeys = Object.keys(changes);
        logger.info(`Secondary sync update for ${existing.param} [${incomingSource}]: ${changedKeys.join(', ')}`);
        return { updated: true, changes: changedKeys, isPrimary: false };
      }

      return { updated: false, changes: [], isPrimary: false };
      
    } catch (error) {
      logger.error(`ComicService.smartUpdate failed: ${error.message}`, { param: existing.param });
      throw error;
    }
  }
};

module.exports = ComicService;
