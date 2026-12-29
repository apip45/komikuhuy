/**
 * ===========================================
 * AF-Komik V2 - MySQL Configuration
 * ===========================================
 * 
 * MySQL connection pool using mysql2/promise.
 * This database is used ONLY for:
 * - Comics (comic metadata and information)
 * - Chapters (chapter data for each comic)
 * - Images/Pages (page images for each chapter)
 * 
 * DO NOT use this database for user/session data.
 */

const mysql = require('mysql2/promise');
const logger = require('../utils/smartLogger');

// MySQL connection pool instance
let pool = null;

/**
 * Resolve slow-query warning threshold in milliseconds.
 *
 * @returns {number}
 */
const getSlowQueryThresholdMs = () => {
  return Math.max(1, parseInt(process.env.SLOW_QUERY_MS, 10) || 300);
};

/**
 * Collapse SQL whitespace and truncate for safe, readable logging.
 * Never includes raw bound parameter values.
 *
 * @param {string} sql
 * @param {number} [maxLength=200]
 * @returns {string}
 */
const normalizeSqlPreview = (sql, maxLength = 200) => {
  const collapsed = String(sql || '').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLength) return collapsed;
  return collapsed.slice(0, maxLength) + '...';
};

/**
 * Create MySQL connection pool
 * Uses connection pooling for better performance and resource management
 */
const createMySQLPool = async () => {
  try {
    // Validate required environment variables
    const requiredVars = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE'];
    for (const varName of requiredVars) {
      if (!process.env[varName]) {
        throw new Error(`${varName} is not defined in environment variables`);
      }
    }

    const port = parseInt(process.env.MYSQL_PORT, 10) || 3306;
    logger.info('[MYSQL] Creating connection pool...', {
      category: 'db',
      host: process.env.MYSQL_HOST,
      port,
      database: process.env.MYSQL_DATABASE,
      user: process.env.MYSQL_USER,
      connectionLimit: 10
    });

    // Create connection pool
    pool = mysql.createPool({
      host: process.env.MYSQL_HOST,
      port,
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD || '',
      database: process.env.MYSQL_DATABASE,
      waitForConnections: true,
      connectionLimit: 10,
      maxIdle: 10,
      idleTimeout: 60000,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0
    });

    // Test the connection
    const connection = await pool.getConnection();
    logger.info('[MYSQL] MySQL connected successfully', {
      category: 'db',
      host: process.env.MYSQL_HOST,
      database: process.env.MYSQL_DATABASE,
      poolSize: 10
    });
    connection.release();

    return pool;

  } catch (error) {
    logger.error('Failed to connect to MySQL', { category: 'db', err: error });
    throw error;
  }
};

/**
 * Get the MySQL connection pool
 * @returns {mysql.Pool} The MySQL connection pool
 */
const getMySQLPool = () => {
  if (!pool) {
    throw new Error('MySQL pool has not been initialized. Call createMySQLPool() first.');
  }
  return pool;
};

/**
 * Execute a query using the connection pool
 * @param {string} sql - SQL query string
 * @param {Array} params - Query parameters for prepared statement
 * @returns {Promise<Array>} Query results
 */
const query = async (sql, params = []) => {
  const startNs = process.hrtime.bigint();
  try {
    const [results] = await getMySQLPool().execute(sql, params);
    const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
    const thresholdMs = getSlowQueryThresholdMs();
    if (durationMs >= thresholdMs) {
      logger.warn('Slow MySQL query detected', {
        category: 'db',
        durationMs,
        thresholdMs,
        sqlPreview: normalizeSqlPreview(sql),
        paramCount: Array.isArray(params) ? params.length : 0
      });
    }
    return results;
  } catch (error) {
    const durationMs = Number((Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(2));
    logger.error('MySQL query error', {
      category: 'db',
      err: error,
      durationMs,
      sqlPreview: normalizeSqlPreview(sql)
    });
    throw error;
  }
};

/**
 * Execute a transaction with multiple queries
 * @param {Function} callback - Async function receiving connection object
 * @returns {Promise<any>} Transaction result
 */
const transaction = async (callback) => {
  const connection = await getMySQLPool().getConnection();
  
  try {
    await connection.beginTransaction();
    const result = await callback(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    logger.error(`MySQL transaction error: ${error.message}`);
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Close the MySQL connection pool
 * Used for graceful shutdown
 */
const closeMySQLPool = async () => {
  if (pool) {
    await pool.end();
    logger.info('MySQL connection pool closed');
  }
};

module.exports = {
  createMySQLPool,
  getMySQLPool,
  query,
  transaction,
  closeMySQLPool,
  getSlowQueryThresholdMs,
  normalizeSqlPreview
};
