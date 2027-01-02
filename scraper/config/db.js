/**
 * ===========================================
 * AF-Komik Scraper - Database Configuration
 * ===========================================
 * 
 * Standalone MySQL connection for the scraper.
 * Does not depend on the main server's database module.
 * 
 * Uses mysql2/promise for async operations.
 */

const mysql = require('mysql2/promise');
const path = require('path');
const logger = require('./logger');

// Load environment variables from server's .env file
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });

// MySQL connection pool instance
let pool = null;

/**
 * Resolve MySQL pool connection limit from override or SCRAPER_DB_POOL_LIMIT env var.
 * Defaults to 5 and clamps to [1, 10] for 1GB VPS safety.
 *
 * @param {number|string|undefined} overrideLimit
 * @returns {number}
 */
const resolvePoolLimit = (overrideLimit) => {
  const raw = overrideLimit !== undefined && overrideLimit !== null && overrideLimit !== ''
    ? overrideLimit
    : process.env.SCRAPER_DB_POOL_LIMIT;
  const parsed = parseInt(raw, 10);
  if (!Number.isInteger(parsed) || Number.isNaN(parsed)) {
    return 5;
  }
  return Math.max(1, Math.min(10, parsed));
};

/**
 * Initialize MySQL connection pool
 * Creates a new pool if one doesn't exist
 * 
 * @param {Object} [options={}]
 * @param {number} [options.connectionLimit] - Optional pool size override (clamped 1..10)
 * @returns {Promise<mysql.Pool>} MySQL connection pool
 */
const initializePool = async (options = {}) => {
  if (pool) {
    return pool;
  }

  // Validate required environment variables
  const requiredVars = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE'];
  const missingVars = requiredVars.filter(v => !process.env[v]);
  
  if (missingVars.length > 0) {
    throw new Error(`Missing required environment variables: ${missingVars.join(', ')}`);
  }

  const connectionLimit = resolvePoolLimit(options.connectionLimit);

  logger.info('Initializing MySQL connection pool...');
  logger.info(`Host: ${process.env.MYSQL_HOST}`);
  logger.info(`Port: ${process.env.MYSQL_PORT || 3306}`);
  logger.info(`Database: ${process.env.MYSQL_DATABASE}`);
  logger.info(`Connection limit: ${connectionLimit}`);

  try {
    pool = mysql.createPool({
      host: process.env.MYSQL_HOST,
      port: parseInt(process.env.MYSQL_PORT) || 3306,
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD || '',
      database: process.env.MYSQL_DATABASE,
      waitForConnections: true,
      connectionLimit,
      maxIdle: connectionLimit,
      idleTimeout: 60000,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0
    });

    // Test connection
    const connection = await pool.getConnection();
    logger.info('MySQL connection test successful');
    connection.release();

    return pool;

  } catch (error) {
    logger.error(`Failed to initialize MySQL pool: ${error.message}`);
    throw error;
  }
};

/**
 * Get the MySQL connection pool
 * Initializes pool if not already done
 * 
 * @returns {Promise<mysql.Pool>} MySQL connection pool
 */
const getPool = async () => {
  if (!pool) {
    await initializePool();
  }
  return pool;
};

/**
 * Execute a SQL query with parameters
 * 
 * @param {string} sql - SQL query string
 * @param {Array} params - Query parameters
 * @returns {Promise<Array>} Query results
 */
const query = async (sql, params = []) => {
  const dbPool = await getPool();
  const [results] = await dbPool.execute(sql, params);
  return results;
};

/**
 * Execute a SQL query and return insert ID
 * Useful for INSERT operations
 * 
 * @param {string} sql - SQL query string
 * @param {Array} params - Query parameters
 * @returns {Promise<Object>} Result with insertId and affectedRows
 */
const insert = async (sql, params = []) => {
  const dbPool = await getPool();
  const [result] = await dbPool.execute(sql, params);
  return {
    insertId: result.insertId,
    affectedRows: result.affectedRows
  };
};

/**
 * Execute multiple queries in a transaction
 * 
 * @param {Function} callback - Async function receiving connection
 * @returns {Promise<any>} Result of callback
 */
const transaction = async (callback) => {
  const dbPool = await getPool();
  const connection = await dbPool.getConnection();
  
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Close the connection pool
 * Should be called when scraper finishes
 */
const closePool = async () => {
  if (pool) {
    logger.info('Closing MySQL connection pool...');
    await pool.end();
    pool = null;
    logger.info('MySQL connection pool closed');
  }
};

/**
 * Run database migrations to ensure all required columns exist
 * Adds new columns if they don't exist (for backward compatibility)
 */
const runMigrations = async () => {
  logger.info('Checking database schema...');
  
  try {
    // Check if status column exists
    const [columns] = await (await getPool()).query(`
      SELECT COLUMN_NAME 
      FROM INFORMATION_SCHEMA.COLUMNS 
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'komik'
    `, [process.env.MYSQL_DATABASE]);
    
    const columnNames = new Set(columns.map(c => c.COLUMN_NAME));
    
    // Add status column if missing
    if (!columnNames.has('status')) {
      logger.info('Adding status column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN status ENUM('Ongoing', 'Completed', 'Hiatus', 'Dropped') 
        DEFAULT 'Ongoing' 
        AFTER latest_chapter
      `);
      logger.info('status column added');
    }
    
    // Add author column if missing
    if (!columnNames.has('author')) {
      logger.info('Adding author column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN author VARCHAR(255) DEFAULT NULL 
        AFTER status
      `);
      logger.info('author column added');
    }
    
    // Add comic_type column if missing
    if (!columnNames.has('comic_type')) {
      logger.info('Adding comic_type column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN comic_type ENUM('Manga', 'Manhwa', 'Manhua', 'Webtoon', 'Other') 
        DEFAULT 'Manga' 
        AFTER author
      `);
      logger.info('comic_type column added');
    }
    
    // Add last_scraped column if missing
    if (!columnNames.has('last_scraped')) {
      logger.info('Adding last_scraped column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN last_scraped TIMESTAMP DEFAULT NULL 
        AFTER comic_type
      `);
      logger.info('last_scraped column added');
    }

    // Add source column if missing
    if (!columnNames.has('source')) {
      logger.info('Adding source column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN source VARCHAR(50) NOT NULL DEFAULT 'komiku' 
        COMMENT 'Scraper source (e.g., komiku, shinigami)'
        AFTER comic_type
      `);
      logger.info('source column added');
    }

    // Add source_id column if missing
    if (!columnNames.has('source_id')) {
      logger.info('Adding source_id column to komik table...');
      await query(`
        ALTER TABLE komik 
        ADD COLUMN source_id VARCHAR(255) DEFAULT NULL 
        COMMENT 'External ID from scraper source (e.g., Shinigami manga_id UUID)'
        AFTER source
      `);
      logger.info('source_id column added');
    }

    // Check chapter columns for multi-source support
    const [chapterColumns] = await (await getPool()).query(`
      SELECT COLUMN_NAME 
      FROM INFORMATION_SCHEMA.COLUMNS 
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'chapter'
    `, [process.env.MYSQL_DATABASE]);

    const chapterColumnNames = new Set(chapterColumns.map(c => c.COLUMN_NAME));

    // Add chapter.source_id column if missing
    if (!chapterColumnNames.has('source_id')) {
      logger.info('Adding source_id column to chapter table...');
      await query(`
        ALTER TABLE chapter 
        ADD COLUMN source_id VARCHAR(255) DEFAULT NULL 
        COMMENT 'External chapter ID from scraper source (e.g., Shinigami chapter_id UUID)'
        AFTER param
      `);
      logger.info('chapter.source_id column added');
    }

    // Add chapter.source column if missing
    if (!chapterColumnNames.has('source')) {
      logger.info('Adding source column to chapter table...');
      await query(`
        ALTER TABLE chapter
        ADD COLUMN source VARCHAR(50) DEFAULT NULL
        COMMENT 'Provider that supplied this chapter (e.g., komiku, shinigami)'
        AFTER source_id
      `);
      logger.info('chapter.source column added');
    }

    // Add chapter.chapter_number column if missing
    if (!chapterColumnNames.has('chapter_number')) {
      logger.info('Adding chapter_number column to chapter table...');
      await query(`
        ALTER TABLE chapter
        ADD COLUMN chapter_number DECIMAL(10,3) DEFAULT NULL
        COMMENT 'Canonical numeric chapter number for cross-provider dedupe'
        AFTER chapter_label
      `);
      logger.info('chapter.chapter_number column added');
    }

    // Ensure komik_source table exists (1 comic <-> N providers)
    await query(`
      CREATE TABLE IF NOT EXISTS komik_source (
        id INT AUTO_INCREMENT PRIMARY KEY COMMENT 'Unique source mapping ID',
        komik_id INT NOT NULL COMMENT 'Foreign key to komik table',
        source VARCHAR(50) NOT NULL COMMENT 'Provider name (e.g., komiku, shinigami)',
        source_id VARCHAR(255) NOT NULL COMMENT 'Provider external ID (slug for komiku, UUID for shinigami)',
        source_url VARCHAR(1000) DEFAULT NULL COMMENT 'Optional canonical URL at provider',
        is_primary TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = original/primary provider for this comic',
        last_synced_at TIMESTAMP NULL DEFAULT NULL COMMENT 'Last successful sync timestamp from this provider',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

        CONSTRAINT fk_komik_source_komik
          FOREIGN KEY (komik_id) REFERENCES komik(id)
          ON DELETE CASCADE ON UPDATE CASCADE,

        UNIQUE KEY uk_komik_source_ext (source, source_id),
        UNIQUE KEY uk_komik_source_pair (komik_id, source),
        INDEX idx_komik_source_komik (komik_id)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Maps one comic to multiple scraper providers'
    `);

    // Ensure chapter multi-provider indexes exist
    const [chapterIndexes] = await (await getPool()).query(`
      SELECT INDEX_NAME
      FROM INFORMATION_SCHEMA.STATISTICS
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'chapter'
    `, [process.env.MYSQL_DATABASE]);
    const chapterIndexNames = new Set(chapterIndexes.map(i => i.INDEX_NAME));

    if (!chapterIndexNames.has('idx_chapter_komik_source')) {
      await query('CREATE INDEX idx_chapter_komik_source ON chapter (komik_id, source)');
    }
    if (!chapterIndexNames.has('idx_chapter_komik_number')) {
      await query('CREATE INDEX idx_chapter_komik_number ON chapter (komik_id, chapter_number)');
    }
    
    logger.info('Database schema check complete');
    
  } catch (error) {
    logger.warn(`Migration check failed: ${error.message}`);
    // Don't throw - allow scraper to continue with existing schema
  }
};

module.exports = {
  resolvePoolLimit,
  initializePool,
  getPool,
  query,
  insert,
  transaction,
  closePool,
  runMigrations
};
