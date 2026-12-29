/**
 * ===========================================
 * AF-Komik V2 - Chapter Model (MySQL)
 * ===========================================
 * 
 * Data access layer for the 'chapter' table in MySQL.
 * Provides async methods to query chapter data with logging.
 * 
 * Table: chapter
 * - id: Primary key (INT, AUTO_INCREMENT)
 * - komik_id: Foreign key to komik table (INT)
 * - param: URL slug (VARCHAR) - e.g., "chapter-1100"
 * - chapter_label: Display label (VARCHAR) - e.g., "Chapter 1100"
 * - release_date: Chapter release timestamp
 * - created_at: Record creation timestamp
 * 
 * Relationships:
 * - chapter.komik_id -> komik.id (Many-to-One)
 * - chapter.id -> image.chapter_id (One-to-Many)
 * 
 * All methods use prepared statements for security.
 */

const { query } = require('../../config/mysql');
const logger = require('../../utils/smartLogger');

/**
 * Extract numeric chapter value from label (fallback to param) for reliable sorting.
 * Handles decimals such as "Chapter 12.5" or "chapter-12-5".
 *
 * @param {string} chapterLabel - Display label (e.g., "Chapter 12.5")
 * @param {string} chapterParam - URL slug fallback (e.g., "chapter-12-5")
 * @returns {number}
 */
function extractChapterNumber(chapterLabel, chapterParam = '') {
  const fromLabel = typeof chapterLabel === 'string'
    ? chapterLabel.match(/(\d+(?:\.\d+)?)/)
    : null;
  if (fromLabel) {
    return parseFloat(fromLabel[1]);
  }

  const fromParam = typeof chapterParam === 'string'
    ? chapterParam.match(/(\d+(?:[.-]\d+)?)/)
    : null;
  if (fromParam) {
    return parseFloat(fromParam[1].replace('-', '.'));
  }

  return 0;
}

/**
 * Return a shallow-copied array of chapters sorted by chapter number.
 * Falls back to numeric id for tie-breaking.
 *
 * @param {Array<Object>} chapters - Chapter records
 * @param {'asc'|'desc'} order - Sort direction (default: 'desc')
 * @returns {Array<Object>}
 */
function sortChaptersByNumber(chapters, order = 'desc') {
  if (!Array.isArray(chapters)) return [];
  const direction = order === 'asc' ? 1 : -1;

  return [...chapters].sort((a, b) => {
    const numA = extractChapterNumber(a?.chapter_label, a?.param);
    const numB = extractChapterNumber(b?.chapter_label, b?.param);
    if (numA !== numB) {
      return (numA - numB) * direction;
    }
    return ((a?.id || 0) - (b?.id || 0)) * direction;
  });
}

/**
 * Chapter model with database operations
 */
const ChapterModel = {
  extractChapterNumber,
  sortChaptersByNumber,
  
  /**
   * Find all chapters for a specific comic
   * 
   * Retrieves chapter list for a comic, sorted by chapter number
   * (descending by default). Used for chapter list on comic detail page.
   * 
   * @param {number} comicId - The comic's database ID
   * @param {'asc'|'desc'} order - Sort direction (default: 'desc')
   * @returns {Promise<Array>} Array of chapter objects
   */
  async findByComicId(comicId, order = 'desc') {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] findByComicId() - Fetching chapters for comic ID: ${comicId}`, { comicId, order });
    logger.debug(`Chapter.findByComicId: comicId=${comicId}`);
    
    try {
      // SQL: Get all chapters for a comic (sorted by chapter number in JS)
      const sql = `
        SELECT 
          id, 
          komik_id, 
          param, 
          chapter_label, 
          release_date, 
          created_at
        FROM chapter
        WHERE komik_id = ?
        ORDER BY id DESC
      `;
      
      const results = await query(sql, [comicId]);
      const sorted = sortChaptersByNumber(results, order);
      const duration = Date.now() - startTime;
      
      logger.debug(`[CHAPTER_MODEL] findByComicId() - Found ${sorted.length} chapters (${duration}ms)`);
      logger.info(`Chapter.findByComicId: ${sorted.length} chapters in ${duration}ms`);
      
      return sorted;
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] findByComicId() - Error: ${error.message}`);
      logger.error(`Chapter.findByComicId error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Find a chapter by comic param and chapter param
   * 
   * Used for chapter reader page. First finds the comic by param,
   * then finds the specific chapter within that comic.
   * 
   * SQL Query:
   * SELECT c.*, k.param as comic_param, k.title as comic_title
   * FROM chapter c
   * INNER JOIN komik k ON c.komik_id = k.id
   * WHERE k.param = ? AND c.param = ?
   * 
   * @param {string} comicParam - Comic URL slug (e.g., "one-piece")
   * @param {string} chapterParam - Chapter URL slug (e.g., "chapter-1100")
   * @returns {Promise<Object|null>} Chapter object with comic info or null
   */
  async findByParams(comicParam, chapterParam) {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] findByParams() - Looking for: ${comicParam}/${chapterParam}`);
    logger.debug(`Chapter.findByParams: comic="${comicParam}", chapter="${chapterParam}"`);
    
    try {
      // SQL: Join chapter with komik to validate both exist
      // Include comic info needed for breadcrumbs and navigation
      const sql = `
        SELECT 
          c.id, 
          c.komik_id, 
          c.param, 
          c.chapter_label, 
          c.release_date, 
          c.created_at,
          k.param as comic_param, 
          k.title as comic_title,
          k.thumbnail as comic_thumbnail
        FROM chapter c
        INNER JOIN komik k ON c.komik_id = k.id
        WHERE k.param = ? AND c.param = ?
        LIMIT 1
      `;
      
      const results = await query(sql, [comicParam, chapterParam]);
      const duration = Date.now() - startTime;
      
      if (results.length === 0) {
        logger.debug(`[CHAPTER_MODEL] findByParams() - Not found: ${comicParam}/${chapterParam} (${duration}ms)`);
        logger.warn(`Chapter.findByParams: not found - ${comicParam}/${chapterParam}`);
        return null;
      }
      
      const chapter = results[0];
      logger.debug(`[CHAPTER_MODEL] findByParams() - Found: "${chapter.chapter_label}" (${duration}ms)`);
      logger.info(`Chapter.findByParams: found "${chapter.chapter_label}" in ${duration}ms`);
      
      return chapter;
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] findByParams() - Error: ${error.message}`);
      logger.error(`Chapter.findByParams error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Find a chapter by its ID
   * 
   * Used for navigation (prev/next chapter).
   * 
   * SQL Query:
   * SELECT * FROM chapter WHERE id = ?
   * 
   * @param {number} id - Chapter ID
   * @returns {Promise<Object|null>} Chapter object or null
   */
  async findById(id) {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] findById() - Looking for chapter ID: ${id}`);
    logger.debug(`Chapter.findById: id=${id}`);
    
    try {
      const sql = `
        SELECT 
          id, 
          komik_id, 
          param, 
          chapter_label, 
          release_date, 
          created_at
        FROM chapter
        WHERE id = ?
        LIMIT 1
      `;
      
      const results = await query(sql, [id]);
      const duration = Date.now() - startTime;
      
      if (results.length === 0) {
        logger.debug(`[CHAPTER_MODEL] findById() - Chapter ID ${id} not found (${duration}ms)`);
        logger.warn(`Chapter.findById: not found - id=${id}`);
        return null;
      }
      
      logger.debug(`[CHAPTER_MODEL] findById() - Found chapter ID ${id} (${duration}ms)`);
      logger.info(`Chapter.findById: found id=${id} in ${duration}ms`);
      
      return results[0];
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] findById() - Error: ${error.message}`);
      logger.error(`Chapter.findById error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get previous and next chapter for navigation
   * 
   * Finds the adjacent chapters based on chapter number ordering (not ID).
   * This properly handles cases like Chapter 1, 1.1, 1.2, 2, etc.
   * 
   * @param {number} comicId - Comic ID
   * @param {number} currentChapterId - Current chapter ID
   * @returns {Promise<Object>} Object with prev and next chapter (or null)
   */
  async getNavigation(comicId, currentChapterId) {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] getNavigation() - Comic: ${comicId}, Current: ${currentChapterId}`);
    logger.debug(`Chapter.getNavigation: comicId=${comicId}, chapterId=${currentChapterId}`);
    
    try {
      // Get ALL chapters for this comic
      const sql = `
        SELECT id, param, chapter_label
        FROM chapter
        WHERE komik_id = ?
        ORDER BY id ASC
      `;
      
      const allChapters = await query(sql, [comicId]);
      
      if (allChapters.length === 0) {
        return { prev: null, next: null };
      }
      
      // Sort chapters by chapter number (ascending)
      const sortedChapters = sortChaptersByNumber(allChapters, 'asc');
      
      // Find current chapter index
      const currentIndex = sortedChapters.findIndex(ch => ch.id === currentChapterId);
      
      if (currentIndex === -1) {
        logger.debug(`[CHAPTER_MODEL] Current chapter not found in list`);
        return { prev: null, next: null };
      }
      
      const prev = currentIndex > 0 ? sortedChapters[currentIndex - 1] : null;
      const next = currentIndex < sortedChapters.length - 1 ? sortedChapters[currentIndex + 1] : null;
      
      const duration = Date.now() - startTime;
      
      logger.debug(`[CHAPTER_MODEL] getNavigation() - Prev: ${prev ? prev.param : 'none'}, Next: ${next ? next.param : 'none'} (${duration}ms)`);
      logger.info(`Chapter.getNavigation: prev=${prev?.param || 'none'}, next=${next?.param || 'none'} in ${duration}ms`);
      
      return { prev, next };
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] getNavigation() - Error: ${error.message}`);
      logger.error(`Chapter.getNavigation error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Count chapters for a specific comic
   * 
   * Used for comic detail page to show chapter count.
   * 
   * SQL Query:
   * SELECT COUNT(*) as total FROM chapter WHERE komik_id = ?
   * 
   * @param {number} comicId - Comic ID
   * @returns {Promise<number>} Chapter count
   */
  async countByComicId(comicId) {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] countByComicId() - Counting chapters for comic ID: ${comicId}`);
    logger.debug(`Chapter.countByComicId: comicId=${comicId}`);
    
    try {
      const sql = `SELECT COUNT(*) as total FROM chapter WHERE komik_id = ?`;
      const results = await query(sql, [comicId]);
      const duration = Date.now() - startTime;
      
      const total = results[0].total;
      logger.debug(`[CHAPTER_MODEL] countByComicId() - Total: ${total} chapters (${duration}ms)`);
      logger.info(`Chapter.countByComicId: ${total} chapters in ${duration}ms`);
      
      return total;
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] countByComicId() - Error: ${error.message}`);
      logger.error(`Chapter.countByComicId error: ${error.message}`);
      throw error;
    }
  },
  
  /**
   * Get first chapter of a comic
   * 
   * Used for "Start Reading" button on comic detail page.
   * 
   * SQL Query:
   * SELECT * FROM chapter WHERE komik_id = ? ORDER BY id ASC LIMIT 1
   * 
   * @param {number} comicId - Comic ID
   * @returns {Promise<Object|null>} First chapter or null
   */
  async getFirstChapter(comicId) {
    const startTime = Date.now();
    
    logger.debug(`[CHAPTER_MODEL] getFirstChapter() - Getting first chapter for comic ID: ${comicId}`);
    logger.debug(`Chapter.getFirstChapter: comicId=${comicId}`);
    
    try {
      const sql = `
        SELECT id, param, chapter_label
        FROM chapter
        WHERE komik_id = ?
        ORDER BY id ASC
      `;
      
      const results = await query(sql, [comicId]);
      const duration = Date.now() - startTime;
      
      if (results.length === 0) {
        logger.debug(`[CHAPTER_MODEL] getFirstChapter() - No chapters found (${duration}ms)`);
        logger.warn(`Chapter.getFirstChapter: no chapters for comicId=${comicId}`);
        return null;
      }
      
      const firstChapter = sortChaptersByNumber(results, 'asc')[0] || null;
      
      logger.debug(`[CHAPTER_MODEL] getFirstChapter() - Found: ${firstChapter.param} (${duration}ms)`);
      logger.info(`Chapter.getFirstChapter: ${firstChapter.param} in ${duration}ms`);
      
      return firstChapter;
      
    } catch (error) {
      logger.error(`[CHAPTER_MODEL] getFirstChapter() - Error: ${error.message}`);
      logger.error(`Chapter.getFirstChapter error: ${error.message}`);
      throw error;
    }
  }
};

module.exports = ChapterModel;
