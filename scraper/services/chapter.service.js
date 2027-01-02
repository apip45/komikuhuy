/**
 * ===========================================
 * AF-Komik Scraper - Chapter Service
 * ===========================================
 * 
 * Database operations for the 'chapter' table.
 * Handles insert, update, and lookup operations.
 * 
 * Table Schema:
 * - id: INT (Primary Key, Auto Increment)
 * - komik_id: INT (Foreign Key to komik)
 * - param: VARCHAR (URL slug)
 * - chapter_label: VARCHAR (Display label)
 * - release_date: TIMESTAMP
 * - created_at: TIMESTAMP
 */

const db = require('../config/db');
const logger = require('../config/logger');

const MAX_CHAPTER_NUMBER = 10000000; // Fits DECIMAL(10,3) (< 10^7)

/**
 * Extract canonical numeric chapter number suitable for DECIMAL(10,3).
 * Returns null for non-numeric or out-of-range labels/params (e.g. "Prologue").
 *
 * @param {string|null|undefined} chapterLabel
 * @param {string|null|undefined} [chapterParam='']
 * @param {number|string|null|undefined} [explicitNumber=null]
 * @returns {number|null}
 */
const extractChapterNumber = (chapterLabel, chapterParam = '', explicitNumber = null) => {
  if (explicitNumber !== null && explicitNumber !== undefined && String(explicitNumber).trim() !== '') {
    const explicitVal = Number(explicitNumber);
    if (Number.isFinite(explicitVal) && explicitVal >= 0 && explicitVal < MAX_CHAPTER_NUMBER) {
      return Math.round(explicitVal * 1000) / 1000;
    }
  }

  let raw = null;

  if (typeof chapterLabel === 'string' && chapterLabel.trim()) {
    const label = chapterLabel.trim();
    const explicitMatch = label.match(/(?:chapter|ch\.?|episode|ep\.?)\s*#?\s*(\d+(?:\.\d+)?)/i);
    if (explicitMatch) {
      raw = explicitMatch[1];
    } else {
      const fallbackMatch = label.match(/(\d+(?:\.\d+)?)/);
      if (fallbackMatch) {
        raw = fallbackMatch[1];
      }
    }
  }

  if (raw === null && typeof chapterParam === 'string' && chapterParam.trim()) {
    const param = chapterParam.trim();
    const paramMatch = param.match(/(?:chapter|ch|episode|ep)[-_](\d+(?:[.-]\d+)?)/i);
    if (paramMatch) {
      raw = paramMatch[1].replace('-', '.');
    }
  }

  if (raw === null) return null;

  const val = parseFloat(raw);
  if (!Number.isFinite(val) || val < 0 || val >= MAX_CHAPTER_NUMBER) {
    return null;
  }

  return Math.round(val * 1000) / 1000;
};

/**
 * Format a chapter number into a canonical fixed-3-decimal string key for JS Set matching.
 * Returns null if the value is not a valid chapter number.
 *
 * @param {number|string|null|undefined} num
 * @returns {string|null}
 */
const toChapterNumberKey = (num) => {
  if (num === null || num === undefined || String(num).trim() === '') return null;
  const val = Number(num);
  if (!Number.isFinite(val) || val < 0 || val >= MAX_CHAPTER_NUMBER) return null;
  return (Math.round(val * 1000) / 1000).toFixed(3);
};

/**
 * Chapter service with database operations
 */
const ChapterService = {
  extractChapterNumber,
  toChapterNumberKey,
  
  /**
   * Get a chapter by comic ID and chapter param
   * 
   * @param {number} comicId - Comic database ID
   * @param {string} param - Chapter URL slug
   * @returns {Promise<Object|null>} Chapter data or null
   */
  async getByParam(comicId, param) {
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE komik_id = ? AND param = ?
      `;
      const results = await db.query(sql, [comicId, param]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ChapterService.getByParam failed: ${error.message}`, { comicId, param });
      throw error;
    }
  },

  /**
   * Get a chapter by comic ID and external source_id
   *
   * @param {number} comicId - Comic database ID
   * @param {string} sourceId - External chapter ID (e.g., UUID)
   * @returns {Promise<Object|null>} Chapter data or null
   */
  async getBySourceId(comicId, sourceId) {
    if (!comicId || !sourceId) return null;
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE komik_id = ? AND source_id = ?
        LIMIT 1
      `;
      const results = await db.query(sql, [comicId, String(sourceId)]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ChapterService.getBySourceId failed: ${error.message}`, { comicId, sourceId });
      throw error;
    }
  },

  /**
   * Get a chapter by comic ID and canonical numeric chapter_number
   *
   * @param {number} comicId - Comic database ID
   * @param {number|string} chapterNumber - Numeric chapter number
   * @returns {Promise<Object|null>} Chapter data or null
   */
  async getByChapterNumber(comicId, chapterNumber) {
    const normalized = extractChapterNumber(null, '', chapterNumber);
    if (!comicId || normalized === null) return null;
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE komik_id = ? AND chapter_number = ?
        LIMIT 1
      `;
      const results = await db.query(sql, [comicId, normalized]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ChapterService.getByChapterNumber failed: ${error.message}`, { comicId, chapterNumber });
      throw error;
    }
  },
  
  /**
   * Get a chapter by its ID
   * 
   * @param {number} id - Chapter ID
   * @returns {Promise<Object|null>} Chapter data or null
   */
  async getById(id) {
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE id = ?
      `;
      const results = await db.query(sql, [id]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ChapterService.getById failed: ${error.message}`, { id });
      throw error;
    }
  },
  
  /**
   * Check if a chapter exists
   * 
   * @param {number} comicId - Comic database ID
   * @param {string} param - Chapter URL slug
   * @returns {Promise<boolean>} True if exists
   */
  async exists(comicId, param) {
    try {
      const sql = 'SELECT id FROM chapter WHERE komik_id = ? AND param = ?';
      const results = await db.query(sql, [comicId, param]);
      return results.length > 0;
    } catch (error) {
      logger.error(`ChapterService.exists failed: ${error.message}`, { comicId, param });
      throw error;
    }
  },
  
  /**
   * Get all chapters for a comic
   * 
   * @param {number} comicId - Comic database ID
   * @returns {Promise<Array>} List of chapters
   */
  async getByComicId(comicId) {
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE komik_id = ?
        ORDER BY id DESC
      `;
      return await db.query(sql, [comicId]);
    } catch (error) {
      logger.error(`ChapterService.getByComicId failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Get all chapters for a comic that do not have any images yet.
   * Used to avoid skipping chapters left imageless after interrupted scrapes.
   *
   * @param {number} comicId - Comic database ID
   * @param {string|null} [sourceFilter=null] - Optional provider filter (matches c.source = ? OR c.source IS NULL)
   * @returns {Promise<Array>} Chapters missing image rows
   */
  async getChaptersWithoutImagesByComicId(comicId, sourceFilter = null) {
    try {
      const params = [comicId];
      let sourceClause = '';
      if (sourceFilter) {
        sourceClause = 'AND (c.source = ? OR c.source IS NULL)';
        params.push(String(sourceFilter).trim().toLowerCase());
      }
      const sql = `
        SELECT c.id, c.komik_id, c.param, c.source_id, c.source, c.chapter_label, c.chapter_number
        FROM chapter c
        LEFT JOIN image i ON i.chapter_id = c.id
        WHERE c.komik_id = ? AND i.id IS NULL
          ${sourceClause}
        ORDER BY c.id ASC
      `;
      return await db.query(sql, params);
    } catch (error) {
      logger.error(`ChapterService.getChaptersWithoutImagesByComicId failed: ${error.message}`, { comicId, sourceFilter });
      throw error;
    }
  },

  /**
   * Load all existing chapter dedupe keys for a comic across providers.
   *
   * @param {number} comicId - Comic database ID
   * @returns {Promise<{params: Set<string>, sourceIds: Set<string>, numbers: Set<string>, count: number, rows: Array}>}
   */
  async getExistingChapterKeys(comicId) {
    try {
      const sql = `
        SELECT id, param, source_id, source, chapter_label, chapter_number
        FROM chapter
        WHERE komik_id = ?
      `;
      const rows = await db.query(sql, [comicId]);
      const params = new Set();
      const sourceIds = new Set();
      const numbers = new Set();

      for (const row of rows) {
        if (row.param) params.add(row.param);
        if (row.source_id) sourceIds.add(row.source_id);
        const num = (row.chapter_number !== null && row.chapter_number !== undefined)
          ? row.chapter_number
          : extractChapterNumber(row.chapter_label, row.param);
        const key = toChapterNumberKey(num);
        if (key !== null) numbers.add(key);
      }

      return { params, sourceIds, numbers, count: rows.length, rows };
    } catch (error) {
      logger.error(`ChapterService.getExistingChapterKeys failed: ${error.message}`, { comicId });
      throw error;
    }
  },

  /**
   * Get all chapter params for a comic (for quick existence check)
   * 
   * @param {number} comicId - Comic database ID
   * @returns {Promise<Set<string>>} Set of chapter params
   */
  async getParamsByComicId(comicId) {
    try {
      const sql = 'SELECT param FROM chapter WHERE komik_id = ?';
      const results = await db.query(sql, [comicId]);
      return new Set(results.map(r => r.param));
    } catch (error) {
      logger.error(`ChapterService.getParamsByComicId failed: ${error.message}`, { comicId });
      throw error;
    }
  },

  /**
   * Get all external chapter source_ids for a comic
   *
   * @param {number} comicId - Comic database ID
   * @returns {Promise<Set<string>>} Set of external source_ids
   */
  async getSourceIdsByComicId(comicId) {
    try {
      const sql = 'SELECT source_id FROM chapter WHERE komik_id = ? AND source_id IS NOT NULL';
      const results = await db.query(sql, [comicId]);
      return new Set(results.map(r => r.source_id));
    } catch (error) {
      logger.error(`ChapterService.getSourceIdsByComicId failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Insert a new chapter
   * 
   * @param {Object} chapter - Chapter data
   * @param {number} chapter.comicId - Comic database ID
   * @param {string} chapter.param - URL slug
   * @param {string|null} [chapter.sourceId] - External chapter ID
   * @param {string|null} [chapter.source] - Provider source name
   * @param {number|string|null} [chapter.number] - Explicit numeric chapter number
   * @param {string} chapter.label - Display label
   * @param {Date|string} chapter.releaseDate - Release date
   * @returns {Promise<Object>} Insert result with insertId and chapterNumber
   */
  async insert(chapter) {
    try {
      const source = chapter.source || null;
      const explicitNumber = chapter.chapterNumber ?? chapter.chapter_number ?? chapter.number ?? null;
      const chapterNumber = extractChapterNumber(chapter.label, chapter.param, explicitNumber);

      const sql = `
        INSERT INTO chapter (komik_id, param, source_id, source, chapter_label, chapter_number, release_date)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `;
      
      const result = await db.insert(sql, [
        chapter.comicId,
        chapter.param,
        chapter.sourceId || chapter.source_id || null,
        source,
        chapter.label,
        chapterNumber,
        chapter.releaseDate || null
      ]);
      
      logger.debug(`Chapter inserted: ${chapter.param} for comic ID ${chapter.comicId}`);
      return { ...result, chapterNumber };
      
    } catch (error) {
      // Handle duplicate entry
      if (error.code === 'ER_DUP_ENTRY') {
        logger.debug(`Chapter already exists: ${chapter.param}`);
        return { insertId: null, duplicate: true };
      }
      logger.error(`ChapterService.insert failed: ${error.message}`, { param: chapter.param });
      throw error;
    }
  },
  
  /**
   * Insert chapter only if it doesn't exist
   * Returns existing chapter ID if already exists
   * 
   * @param {Object} chapter - Chapter data
   * @returns {Promise<Object>} Result with id and action
   */
  async insertIfNotExists(chapter) {
    try {
      // Check if exists first (prefer external source_id when present)
      let existing = null;
      if (chapter.sourceId || chapter.source_id) {
        existing = await this.getBySourceId(chapter.comicId, chapter.sourceId || chapter.source_id);
      }
      if (!existing) {
        existing = await this.getByParam(chapter.comicId, chapter.param);
      }
      
      if (existing) {
        return { 
          id: existing.id, 
          action: 'exists',
          isNew: false
        };
      }
      
      // Insert new chapter
      const result = await this.insert(chapter);
      
      if (result.duplicate) {
        // Race condition - another process inserted it
        const created = await this.getByParam(chapter.comicId, chapter.param);
        return { 
          id: created ? created.id : null, 
          action: 'exists',
          isNew: false
        };
      }
      
      return { 
        id: result.insertId, 
        action: 'inserted',
        isNew: true
      };
      
    } catch (error) {
      logger.error(`ChapterService.insertIfNotExists failed: ${error.message}`, { 
        comicId: chapter.comicId, 
        param: chapter.param 
      });
      throw error;
    }
  },
  
  /**
   * Bulk insert chapters (skip existing)
   * 
   * @param {number} comicId - Comic database ID
   * @param {Array} chapters - Array of chapter data
   * @returns {Promise<Object>} Summary of insertions
   */
  async bulkInsert(comicId, chapters) {
    try {
      // Get existing params
      const existingParams = await this.getParamsByComicId(comicId);
      
      // Filter new chapters
      const newChapters = chapters.filter(ch => !existingParams.has(ch.param));
      
      if (newChapters.length === 0) {
        return { inserted: 0, skipped: chapters.length, total: chapters.length };
      }
      
      // Insert new chapters one by one (to handle individual errors)
      let inserted = 0;
      for (const chapter of newChapters) {
        try {
          await this.insert({
            comicId,
            param: chapter.param,
            label: chapter.label,
            releaseDate: chapter.releaseDate
          });
          inserted++;
        } catch (error) {
          logger.warn(`Failed to insert chapter ${chapter.param}: ${error.message}`);
        }
      }
      
      logger.info(`Bulk insert: ${inserted}/${newChapters.length} chapters for comic ID ${comicId}`);
      
      return { 
        inserted, 
        skipped: chapters.length - newChapters.length,
        failed: newChapters.length - inserted,
        total: chapters.length 
      };
      
    } catch (error) {
      logger.error(`ChapterService.bulkInsert failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Get chapter count for a comic
   * 
   * @param {number} comicId - Comic database ID
   * @returns {Promise<number>} Chapter count
   */
  async countByComicId(comicId) {
    try {
      const sql = 'SELECT COUNT(*) as count FROM chapter WHERE komik_id = ?';
      const results = await db.query(sql, [comicId]);
      return results[0].count;
    } catch (error) {
      logger.error(`ChapterService.countByComicId failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Get total chapter count across all comics
   * 
   * @returns {Promise<number>} Total chapter count
   */
  async count() {
    try {
      const sql = 'SELECT COUNT(*) as count FROM chapter';
      const results = await db.query(sql);
      return results[0].count;
    } catch (error) {
      logger.error(`ChapterService.count failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get the latest chapter for a comic
   * 
   * @param {number} comicId - Comic database ID
   * @returns {Promise<Object|null>} Latest chapter or null
   */
  async getLatest(comicId) {
    try {
      const sql = `
        SELECT id, komik_id, param, source_id, source, chapter_label, chapter_number, release_date, created_at
        FROM chapter
        WHERE komik_id = ?
        ORDER BY id DESC
        LIMIT 1
      `;
      const results = await db.query(sql, [comicId]);
      return results.length > 0 ? results[0] : null;
    } catch (error) {
      logger.error(`ChapterService.getLatest failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Find missing chapters by comparing scraped chapters with database
   * Returns chapters that exist on website but not in database
   * 
   * @param {number} comicId - Comic database ID
   * @param {Array} scrapedChapters - Chapters from website
   * @returns {Promise<Array>} Missing chapters
   */
  async findMissingChapters(comicId, scrapedChapters) {
    try {
      const existingParams = await this.getParamsByComicId(comicId);
      const missing = scrapedChapters.filter(ch => !existingParams.has(ch.param));
      
      logger.debug(`Found ${missing.length} missing chapters for comic ID ${comicId}`);
      return missing;
    } catch (error) {
      logger.error(`ChapterService.findMissingChapters failed: ${error.message}`, { comicId });
      throw error;
    }
  },
  
  /**
   * Get comics with incomplete chapter data
   * Compares database chapter count with expected count from latest scrape
   * 
   * @param {number} limit - Maximum comics to return
   * @returns {Promise<Array>} Comics with potentially missing chapters
   */
  async getComicsWithIncompleteChapters(limit = 100) {
    try {
      // Get comics where scraped chapter count doesn't match DB count
      // Or comics that haven't been fully verified
      const sql = `
        SELECT 
          k.id,
          k.param,
          k.title,
          k.status,
          COUNT(c.id) as db_chapter_count,
          k.last_scraped
        FROM komik k
        LEFT JOIN chapter c ON c.komik_id = k.id
        GROUP BY k.id
        ORDER BY k.last_scraped ASC
        LIMIT ?
      `;
      return await db.query(sql, [limit]);
    } catch (error) {
      logger.error(`ChapterService.getComicsWithIncompleteChapters failed: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Sync chapters - insert all missing chapters from scraped data
   * Deduplicates across providers by param, source_id, and canonical chapter_number.
   * 
   * @param {number} comicId - Comic database ID
   * @param {Array} scrapedChapters - All chapters from website
   * @param {Object} [opts={}] - Optional sync metadata
   * @param {string|null} [opts.source] - Provider source tag for newly inserted chapters
   * @returns {Promise<Object>} Sync result summary
   */
  async syncChapters(comicId, scrapedChapters, opts = {}) {
    try {
      const defaultSource = opts.source ? String(opts.source).trim().toLowerCase() : null;
      const existing = await this.getExistingChapterKeys(comicId);
      const existingCount = existing.count;
      const scrapedCount = scrapedChapters.length;

      const seenParams = new Set();
      const seenSourceIds = new Set();
      const seenNumbers = new Set();
      
      // Find missing chapters (dedupe by param, external source_id, canonical chapter_number, and within-batch)
      const missingChapters = scrapedChapters.filter(ch => {
        if (!ch || !ch.param) return false;
        const chSourceId = ch.sourceId || ch.source_id || null;
        const chNum = extractChapterNumber(
          ch.label,
          ch.param,
          ch.chapterNumber ?? ch.chapter_number ?? ch.number ?? null
        );
        const chNumKey = toChapterNumberKey(chNum);

        if (existing.params.has(ch.param) || seenParams.has(ch.param)) return false;
        if (chSourceId && (existing.sourceIds.has(chSourceId) || seenSourceIds.has(chSourceId))) return false;
        if (chNumKey !== null && (existing.numbers.has(chNumKey) || seenNumbers.has(chNumKey))) return false;

        seenParams.add(ch.param);
        if (chSourceId) seenSourceIds.add(chSourceId);
        if (chNumKey !== null) seenNumbers.add(chNumKey);
        return true;
      });
      
      if (missingChapters.length === 0) {
        return {
          existingCount,
          scrapedCount,
          missingCount: 0,
          insertedCount: 0,
          insertedChapters: [],
          status: 'complete'
        };
      }
      
      // Insert missing chapters
      let insertedCount = 0;
      const insertedChapters = [];
      for (const chapter of missingChapters) {
        try {
          const chSource = chapter.source || defaultSource || null;
          const chSourceId = chapter.sourceId || chapter.source_id || null;
          const chNumber = chapter.chapterNumber ?? chapter.chapter_number ?? chapter.number ?? null;

          const result = await this.insert({
            comicId,
            param: chapter.param,
            sourceId: chSourceId,
            source: chSource,
            number: chNumber,
            label: chapter.label,
            releaseDate: chapter.releaseDate
          });
          if (result.insertId) {
            insertedCount++;
            insertedChapters.push({
              id: result.insertId,
              param: chapter.param,
              sourceId: chSourceId,
              source: chSource,
              label: chapter.label,
              chapterNumber: result.chapterNumber ?? null
            });
          }
        } catch (err) {
          logger.warn(`Failed to insert missing chapter ${chapter.param}: ${err.message}`);
        }
      }
      
      logger.info(`Synced chapters for comic ${comicId}: ${insertedCount}/${missingChapters.length} missing chapters inserted`);
      
      return {
        existingCount,
        scrapedCount,
        missingCount: missingChapters.length,
        insertedCount,
        insertedChapters,
        status: insertedCount === missingChapters.length ? 'synced' : 'partial'
      };
    } catch (error) {
      logger.error(`ChapterService.syncChapters failed: ${error.message}`, { comicId });
      throw error;
    }
  }
};

module.exports = ChapterService;
