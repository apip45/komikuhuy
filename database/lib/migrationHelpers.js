/**
 * ===========================================
 * AF-Komik V2 - Migration Helpers (MySQL)
 * ===========================================
 *
 * Safe, idempotent DDL helpers and SQL statement parsing utilities
 * used by the CLI migration runner and individual migration files.
 */

const IDENTIFIER_REGEX = /^[a-zA-Z0-9_$-]+$/;

/**
 * Validate and escape a MySQL identifier with backticks.
 * Prevents SQL injection when interpolating table/column/index/db names.
 *
 * @param {string} name - Identifier name
 * @returns {string} Escaped identifier wrapped in backticks
 */
const escapeIdentifier = (name) => {
  if (typeof name !== 'string' || !IDENTIFIER_REGEX.test(name)) {
    throw new Error(`Invalid MySQL identifier: "${name}"`);
  }
  return `\`${name}\``;
};

/**
 * Check if a table exists in the given database.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @returns {Promise<boolean>}
 */
const tableExists = async (connection, dbName, tableName) => {
  const [rows] = await connection.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1`,
    [dbName, tableName]
  );
  return rows.length > 0;
};

/**
 * Check if a column exists on a table.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} columnName
 * @returns {Promise<boolean>}
 */
const columnExists = async (connection, dbName, tableName, columnName) => {
  const [rows] = await connection.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [dbName, tableName, columnName]
  );
  return rows.length > 0;
};

/**
 * Check if an index exists on a table.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} indexName
 * @returns {Promise<boolean>}
 */
const indexExists = async (connection, dbName, tableName, indexName) => {
  const [rows] = await connection.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [dbName, tableName, indexName]
  );
  return rows.length > 0;
};

/**
 * Add a column to a table only if it does not already exist.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} columnName
 * @param {string} columnDefinitionSql - e.g. "VARCHAR(255) DEFAULT NULL AFTER status"
 * @returns {Promise<{ skipped: boolean }>}
 */
const addColumnIfNotExists = async (connection, dbName, tableName, columnName, columnDefinitionSql) => {
  const exists = await columnExists(connection, dbName, tableName, columnName);
  if (exists) {
    return { skipped: true };
  }

  const sql = `ALTER TABLE ${escapeIdentifier(tableName)} ADD COLUMN ${escapeIdentifier(columnName)} ${columnDefinitionSql}`;
  await connection.query(sql);
  return { skipped: false };
};

/**
 * Drop a column from a table only if it exists.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} columnName
 * @returns {Promise<{ skipped: boolean }>}
 */
const dropColumnIfExists = async (connection, dbName, tableName, columnName) => {
  const exists = await columnExists(connection, dbName, tableName, columnName);
  if (!exists) {
    return { skipped: true };
  }

  const sql = `ALTER TABLE ${escapeIdentifier(tableName)} DROP COLUMN ${escapeIdentifier(columnName)}`;
  await connection.query(sql);
  return { skipped: false };
};

/**
 * Create an index on a table only if it does not already exist.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} indexName
 * @param {string} columnsSql - e.g. "status" or "title(100)" or "komik_id, param"
 * @param {Object} [options]
 * @param {boolean} [options.unique=false] - Create a UNIQUE index
 * @param {boolean} [options.fulltext=false] - Create a FULLTEXT index
 * @returns {Promise<{ skipped: boolean }>}
 */
const addIndexIfNotExists = async (connection, dbName, tableName, indexName, columnsSql, options = {}) => {
  const exists = await indexExists(connection, dbName, tableName, indexName);
  if (exists) {
    return { skipped: true };
  }

  const indexType = options.unique ? 'UNIQUE ' : (options.fulltext ? 'FULLTEXT ' : '');
  const sql = `CREATE ${indexType}INDEX ${escapeIdentifier(indexName)} ON ${escapeIdentifier(tableName)} (${columnsSql})`;
  await connection.query(sql);
  return { skipped: false };
};

/**
 * Drop an index from a table only if it exists.
 *
 * @param {import('mysql2/promise').Connection} connection
 * @param {string} dbName
 * @param {string} tableName
 * @param {string} indexName
 * @returns {Promise<{ skipped: boolean }>}
 */
const dropIndexIfExists = async (connection, dbName, tableName, indexName) => {
  const exists = await indexExists(connection, dbName, tableName, indexName);
  if (!exists) {
    return { skipped: true };
  }

  const sql = `DROP INDEX ${escapeIdentifier(indexName)} ON ${escapeIdentifier(tableName)}`;
  await connection.query(sql);
  return { skipped: false };
};

/**
 * Quote-aware SQL statement splitter.
 * Strips `--` single-line comments and `/* ... *\/` block comments outside
 * string/backtick literals, then splits on `;`.
 *
 * @param {string} sql
 * @returns {string[]} Non-empty trimmed SQL statements
 */
const splitSqlStatements = (sql) => {
  if (!sql || typeof sql !== 'string') {
    return [];
  }

  const statements = [];
  let current = '';
  let quote = null; // "'", '"', or '`'
  const len = sql.length;

  for (let i = 0; i < len; i++) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (quote) {
      current += ch;
      if (ch === '\\' && quote !== '`' && i + 1 < len) {
        current += sql[i + 1];
        i++;
      } else if (ch === quote) {
        // Handle doubled-quote escaping (e.g. '' or "" or ``)
        if (next === quote) {
          current += next;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }

    // Single-line comment: --
    if (ch === '-' && next === '-') {
      while (i < len && sql[i] !== '\n') {
        i++;
      }
      if (i < len && sql[i] === '\n') {
        current += '\n';
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(sql[i] === '*' && sql[i + 1] === '/')) {
        i++;
      }
      i++; // Skip closing '/'
      current += ' ';
      continue;
    }

    // Enter string or identifier literal
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }

    // Statement terminator
    if (ch === ';') {
      const trimmed = current.trim();
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = '';
      continue;
    }

    current += ch;
  }

  const trailing = current.trim();
  if (trailing.length > 0) {
    statements.push(trailing);
  }

  return statements;
};

/**
 * Parse a SQL migration file supporting optional `-- @up` and `-- @down` markers.
 * If no markers are present, treats the entire file as UP migration with no DOWN.
 *
 * @param {string} content - Raw SQL file content
 * @returns {{ upSql: string, downSql: string|null, upStatements: string[], downStatements: string[] }}
 */
const parseSqlMigration = (content) => {
  const upMarkerRegex = /^\s*--\s*@up\b.*$/im;
  const downMarkerRegex = /^\s*--\s*@down\b.*$/im;

  const hasUpMarker = upMarkerRegex.test(content);
  const hasDownMarker = downMarkerRegex.test(content);

  if (!hasUpMarker && !hasDownMarker) {
    const upSql = content;
    return {
      upSql,
      downSql: null,
      upStatements: splitSqlStatements(upSql),
      downStatements: []
    };
  }

  const lines = content.split(/\r?\n/);
  const upLines = [];
  const downLines = [];
  let section = null;

  for (const line of lines) {
    if (/^\s*--\s*@up\b/i.test(line)) {
      section = 'up';
      continue;
    }
    if (/^\s*--\s*@down\b/i.test(line)) {
      section = 'down';
      continue;
    }

    if (section === 'up') {
      upLines.push(line);
    } else if (section === 'down') {
      downLines.push(line);
    }
  }

  const upSql = upLines.join('\n').trim();
  const downSql = hasDownMarker ? downLines.join('\n').trim() : null;

  return {
    upSql,
    downSql: downSql || null,
    upStatements: splitSqlStatements(upSql),
    downStatements: downSql ? splitSqlStatements(downSql) : []
  };
};

module.exports = {
  escapeIdentifier,
  tableExists,
  columnExists,
  indexExists,
  addColumnIfNotExists,
  dropColumnIfExists,
  addIndexIfNotExists,
  dropIndexIfExists,
  splitSqlStatements,
  parseSqlMigration
};
