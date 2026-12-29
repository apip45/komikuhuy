#!/usr/bin/env node
/**
 * ===========================================
 * AF-Komik V2 - Database Migration CLI
 * ===========================================
 *
 * Manages MySQL schema migrations (with version tracking, batch rollbacks,
 * advisory locking, SHA-256 checksums, and idempotent DDL helpers) as well
 * as MongoDB Mongoose index synchronization.
 *
 * Usage:
 *   node database/migrate.js [command] [options]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

// Load environment variables from project root .env
require('dotenv').config({ path: path.resolve(__dirname, '../.env') });

const helpers = require('./lib/migrationHelpers');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const LOCK_NAME = 'af_komik_migrations';
const LOCK_TIMEOUT_SECONDS = 10;
const MIGRATION_FILE_REGEX = /^(\d{3,})_(.+)\.(js|sql)$/;
const CREATE_DB_ACCESS_ERRORS = new Set([
  'ER_DBACCESS_DENIED_ERROR',
  'ER_ACCESS_DENIED_ERROR',
  'ER_SPECIFIC_ACCESS_DENIED_ERROR'
]);

/**
 * Compute SHA-256 hex checksum for a string.
 * @param {string} content
 * @returns {string}
 */
const computeChecksum = (content) => {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
};

/**
 * Parse CLI arguments into command, positionals, and options.
 * @param {string[]} argv - Arguments excluding node and script path
 */
const parseArgs = (argv = []) => {
  const options = {
    dryRun: false,
    force: false,
    sql: false,
    all: false,
    step: null,
    help: false
  };
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--force') {
      options.force = true;
    } else if (arg === '--sql') {
      options.sql = true;
    } else if (arg === '--all') {
      options.all = true;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('--step=')) {
      const value = arg.slice('--step='.length);
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --step value: "${value}". Must be a positive integer.`);
      }
      options.step = parsed;
    } else if (arg === '--step') {
      const value = argv[i + 1];
      const parsed = Number(value);
      if (!value || !Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --step value: "${value || ''}". Must be a positive integer.`);
      }
      options.step = parsed;
      i++;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag: ${arg}. Run with --help to see available options.`);
    } else {
      positionals.push(arg);
    }
  }

  let command = positionals[0] ? positionals[0].toLowerCase() : 'up';
  if (options.help) {
    command = 'help';
  }

  return {
    command,
    args: positionals.slice(1),
    options
  };
};

/**
 * Sanitize a user-provided migration name into snake_case.
 * @param {string} rawName
 * @returns {string}
 */
const sanitizeMigrationName = (rawName) => {
  if (!rawName || typeof rawName !== 'string') {
    throw new Error('Migration name is required. Example: npm run migrate:create -- add_views_column');
  }

  const sanitized = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!sanitized) {
    throw new Error(`Invalid migration name: "${rawName}". Use alphanumeric characters or underscores.`);
  }

  return sanitized;
};

/**
 * Connect to MySQL. Attempts to create the target database if it does not exist,
 * falling back to direct connection when CREATE DATABASE is denied.
 *
 * @returns {Promise<{ connection: import('mysql2/promise').Connection, dbName: string }>}
 */
const connectMySQL = async () => {
  const requiredVars = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_DATABASE'];
  const missingVars = requiredVars.filter((name) => !process.env[name]);
  if (missingVars.length > 0) {
    throw new Error(`Missing required environment variable(s): ${missingVars.join(', ')}`);
  }

  const dbName = process.env.MYSQL_DATABASE;
  const baseConfig = {
    host: process.env.MYSQL_HOST,
    port: parseInt(process.env.MYSQL_PORT, 10) || 3306,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD || '',
    multipleStatements: false
  };

  let connection;
  try {
    connection = await mysql.createConnection(baseConfig);
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS ${helpers.escapeIdentifier(dbName)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await connection.query(`USE ${helpers.escapeIdentifier(dbName)}`);
    return { connection, dbName };
  } catch (error) {
    if (connection) {
      await connection.end().catch(() => {});
      connection = null;
    }

    if (CREATE_DB_ACCESS_ERRORS.has(error.code)) {
      const fallbackConn = await mysql.createConnection({
        ...baseConfig,
        database: dbName
      });
      return { connection: fallbackConn, dbName };
    }

    throw error;
  }
};

/**
 * Execute a callback while holding a MySQL advisory lock.
 *
 * @template T
 * @param {import('mysql2/promise').Connection} connection
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
const withMigrationLock = async (connection, fn) => {
  const [rows] = await connection.query('SELECT GET_LOCK(?, ?) AS acquired', [
    LOCK_NAME,
    LOCK_TIMEOUT_SECONDS
  ]);
  const acquired = rows && rows[0] ? Number(rows[0].acquired) : 0;

  if (acquired !== 1) {
    throw new Error(
      `Could not acquire migration lock "${LOCK_NAME}" within ${LOCK_TIMEOUT_SECONDS}s. Another migration may be running.`
    );
  }

  try {
    return await fn();
  } finally {
    await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]).catch(() => {});
  }
};

/**
 * Ensure the schema_migrations tracking table exists.
 * @param {import('mysql2/promise').Connection} connection
 */
const ensureMigrationsTable = async (connection) => {
  await connection.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INT AUTO_INCREMENT PRIMARY KEY,
      version VARCHAR(255) NOT NULL UNIQUE,
      name VARCHAR(255) NOT NULL,
      batch INT NOT NULL DEFAULT 1,
      checksum VARCHAR(64) NOT NULL,
      executed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      execution_time_ms INT DEFAULT 0
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
};

/**
 * Fetch all applied migration records ordered by version ascending.
 * @param {import('mysql2/promise').Connection} connection
 * @returns {Promise<Array<Object>>}
 */
const getAppliedMigrations = async (connection) => {
  const [rows] = await connection.query(
    `SELECT id, version, name, batch, checksum, executed_at, execution_time_ms
     FROM schema_migrations
     ORDER BY version ASC`
  );
  return rows;
};

/**
 * Discover and load versioned migration files matching /^\d{3,}_.+\.(js|sql)$/.
 * Legacy files without numeric prefix (e.g. add_status_author.sql) are ignored.
 *
 * @param {string} [migrationsDir=MIGRATIONS_DIR]
 * @returns {Array<Object>}
 */
const loadMigrationFiles = (migrationsDir = MIGRATIONS_DIR) => {
  if (!fs.existsSync(migrationsDir)) {
    return [];
  }

  const entries = fs.readdirSync(migrationsDir, { withFileTypes: true });
  const matched = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;

    const match = entry.name.match(MIGRATION_FILE_REGEX);
    if (!match) continue;

    const [, prefix, slug, ext] = match;
    const version = `${prefix}_${slug}`;
    const fullPath = path.join(migrationsDir, entry.name);
    const content = fs.readFileSync(fullPath, 'utf8');
    const checksum = computeChecksum(content);

    matched.push({
      prefixNum: parseInt(prefix, 10),
      prefix,
      version,
      name: slug,
      filename: entry.name,
      ext,
      filePath: fullPath,
      checksum,
      content
    });
  }

  // Sort by numeric prefix first, then full filename
  matched.sort((a, b) => {
    if (a.prefixNum !== b.prefixNum) {
      return a.prefixNum - b.prefixNum;
    }
    return a.filename.localeCompare(b.filename);
  });

  // Check for duplicate version identifiers
  const seenVersions = new Set();
  for (const item of matched) {
    if (seenVersions.has(item.version)) {
      throw new Error(`Duplicate migration version detected: "${item.version}" (${item.filename})`);
    }
    seenVersions.add(item.version);
  }

  return matched.map((item) => {
    if (item.ext === 'js') {
      const resolved = require.resolve(item.filePath);
      delete require.cache[resolved];
      const mod = require(resolved);

      if (!mod || typeof mod.up !== 'function') {
        throw new Error(`Invalid JS migration "${item.filename}": must export an async up(connection, helpers) function.`);
      }

      return {
        version: item.version,
        name: item.name,
        filename: item.filename,
        ext: item.ext,
        filePath: item.filePath,
        checksum: item.checksum,
        description: mod.description || item.name.replace(/_/g, ' '),
        hasDown: typeof mod.down === 'function',
        up: mod.up,
        down: typeof mod.down === 'function' ? mod.down : null
      };
    }

    const parsed = helpers.parseSqlMigration(item.content);
    if (parsed.upStatements.length === 0) {
      throw new Error(`Invalid SQL migration "${item.filename}": contains no UP statements.`);
    }

    const up = async (connection) => {
      for (const stmt of parsed.upStatements) {
        await connection.query(stmt);
      }
    };

    const down = parsed.downStatements.length > 0
      ? async (connection) => {
          for (const stmt of parsed.downStatements) {
            await connection.query(stmt);
          }
        }
      : null;

    return {
      version: item.version,
      name: item.name,
      filename: item.filename,
      ext: item.ext,
      filePath: item.filePath,
      checksum: item.checksum,
      description: item.name.replace(/_/g, ' '),
      hasDown: down !== null,
      up,
      down
    };
  });
};

/**
 * Create the context helpers object passed into JS migrations.
 * @param {string} dbName
 */
const buildMigrationHelpers = (dbName) => ({
  ...helpers,
  dbName
});

/**
 * Run all pending migrations under a single incremented batch number.
 */
const runUp = async (connection, dbName, { dryRun = false, migrationsDir = MIGRATIONS_DIR, log = console.log } = {}) => {
  await ensureMigrationsTable(connection);

  const files = loadMigrationFiles(migrationsDir);
  const applied = await getAppliedMigrations(connection);
  const appliedMap = new Map(applied.map((row) => [row.version, row]));

  const pending = files.filter((file) => !appliedMap.has(file.version));

  // Warn if any already-applied migration was modified on disk
  for (const file of files) {
    const record = appliedMap.get(file.version);
    if (record && record.checksum !== file.checksum) {
      log(`[WARN] Checksum mismatch for applied migration ${file.version} (file was modified after execution).`);
    }
  }

  if (pending.length === 0) {
    log('No pending MySQL migrations.');
    return { executed: [], batch: null, dryRun };
  }

  const maxBatch = applied.reduce((max, row) => Math.max(max, Number(row.batch) || 0), 0);
  const nextBatch = maxBatch + 1;
  const migrationHelpers = buildMigrationHelpers(dbName);
  const executed = [];

  if (dryRun) {
    log(`[DRY-RUN] Would run ${pending.length} pending migration(s) in batch ${nextBatch}:`);
    for (const migration of pending) {
      log(`  -> ${migration.filename} (${migration.description})`);
      executed.push({ version: migration.version, filename: migration.filename, batch: nextBatch, dryRun: true });
    }
    return { executed, batch: nextBatch, dryRun: true };
  }

  log(`Running ${pending.length} pending migration(s) (batch ${nextBatch})...`);

  for (const migration of pending) {
    const start = Date.now();
    await migration.up(connection, migrationHelpers);
    const durationMs = Date.now() - start;

    await connection.query(
      `INSERT INTO schema_migrations (version, name, batch, checksum, execution_time_ms)
       VALUES (?, ?, ?, ?, ?)`,
      [migration.version, migration.name, nextBatch, migration.checksum, durationMs]
    );

    log(`  [OK] ${migration.filename} (${durationMs}ms)`);
    executed.push({
      version: migration.version,
      filename: migration.filename,
      batch: nextBatch,
      executionTimeMs: durationMs
    });
  }

  log(`Completed ${executed.length} migration(s) in batch ${nextBatch}.`);
  return { executed, batch: nextBatch, dryRun: false };
};

/**
 * Roll back applied migrations (latest batch by default, or --step=N, or --all).
 */
const runRollback = async (
  connection,
  dbName,
  { step = null, all = false, dryRun = false, migrationsDir = MIGRATIONS_DIR, log = console.log } = {}
) => {
  await ensureMigrationsTable(connection);

  const files = loadMigrationFiles(migrationsDir);
  const fileMap = new Map(files.map((file) => [file.version, file]));
  const applied = await getAppliedMigrations(connection);

  if (applied.length === 0) {
    log('No applied MySQL migrations to roll back.');
    return { rolledBack: [], dryRun };
  }

  // Determine target migrations in reverse execution order (newest first)
  const reversed = [...applied].sort((a, b) => {
    if (a.version !== b.version) {
      return b.version.localeCompare(a.version);
    }
    return (b.id || 0) - (a.id || 0);
  });

  let targets;
  if (all) {
    targets = reversed;
  } else if (step !== null) {
    targets = reversed.slice(0, step);
  } else {
    const latestBatch = applied.reduce((max, row) => Math.max(max, Number(row.batch) || 0), 0);
    targets = reversed.filter((row) => Number(row.batch) === latestBatch);
  }

  if (targets.length === 0) {
    log('No migrations matched rollback target.');
    return { rolledBack: [], dryRun };
  }

  // Validate all target files exist and implement down() before executing any
  for (const record of targets) {
    const migration = fileMap.get(record.version);
    if (!migration) {
      throw new Error(`Cannot roll back "${record.version}": migration file not found.`);
    }
    if (!migration.hasDown || typeof migration.down !== 'function') {
      throw new Error(`Cannot roll back "${migration.filename}": no down() migration defined.`);
    }
  }

  const migrationHelpers = buildMigrationHelpers(dbName);
  const rolledBack = [];

  if (dryRun) {
    log(`[DRY-RUN] Would roll back ${targets.length} migration(s):`);
    for (const record of targets) {
      const migration = fileMap.get(record.version);
      log(`  <- ${migration.filename} (batch ${record.batch})`);
      rolledBack.push({ version: record.version, filename: migration.filename, batch: record.batch, dryRun: true });
    }
    return { rolledBack, dryRun: true };
  }

  log(`Rolling back ${targets.length} migration(s)...`);

  for (const record of targets) {
    const migration = fileMap.get(record.version);
    const start = Date.now();
    await migration.down(connection, migrationHelpers);
    const durationMs = Date.now() - start;

    await connection.query('DELETE FROM schema_migrations WHERE version = ?', [record.version]);

    log(`  [OK] Rolled back ${migration.filename} (${durationMs}ms)`);
    rolledBack.push({
      version: record.version,
      filename: migration.filename,
      batch: record.batch,
      executionTimeMs: durationMs
    });
  }

  log(`Rolled back ${rolledBack.length} migration(s).`);
  return { rolledBack, dryRun: false };
};

/**
 * Print and return the status of all discovered and applied migrations.
 */
const runStatus = async (connection, _dbName, { migrationsDir = MIGRATIONS_DIR, log = console.log } = {}) => {
  await ensureMigrationsTable(connection);

  const files = loadMigrationFiles(migrationsDir);
  const applied = await getAppliedMigrations(connection);
  const appliedMap = new Map(applied.map((row) => [row.version, row]));
  const fileVersions = new Set(files.map((file) => file.version));

  const rows = [];

  for (const file of files) {
    const record = appliedMap.get(file.version);
    if (!record) {
      rows.push({
        status: 'PENDING',
        version: file.version,
        batch: '-',
        time: '-'
      });
    } else if (record.checksum !== file.checksum) {
      rows.push({
        status: 'MODIFIED',
        version: file.version,
        batch: String(record.batch),
        time: `${record.execution_time_ms ?? 0}ms`
      });
    } else {
      rows.push({
        status: 'APPLIED',
        version: file.version,
        batch: String(record.batch),
        time: `${record.execution_time_ms ?? 0}ms`
      });
    }
  }

  for (const record of applied) {
    if (!fileVersions.has(record.version)) {
      rows.push({
        status: 'MISSING FILE',
        version: record.version,
        batch: String(record.batch),
        time: `${record.execution_time_ms ?? 0}ms`
      });
    }
  }

  if (rows.length === 0) {
    log('No migrations found.');
    return rows;
  }

  const colStatus = Math.max(6, ...rows.map((r) => r.status.length));
  const colVersion = Math.max(7, ...rows.map((r) => r.version.length));
  const colBatch = Math.max(5, ...rows.map((r) => r.batch.length));
  const colTime = Math.max(4, ...rows.map((r) => r.time.length));

  const pad = (val, width) => val.padEnd(width, ' ');
  const sep = `${'-'.repeat(colStatus)}  ${'-'.repeat(colVersion)}  ${'-'.repeat(colBatch)}  ${'-'.repeat(colTime)}`;

  log(`${pad('STATUS', colStatus)}  ${pad('VERSION', colVersion)}  ${pad('BATCH', colBatch)}  ${pad('TIME', colTime)}`);
  log(sep);
  for (const r of rows) {
    log(`${pad(r.status, colStatus)}  ${pad(r.version, colVersion)}  ${pad(r.batch, colBatch)}  ${pad(r.time, colTime)}`);
  }

  const pendingCount = rows.filter((r) => r.status === 'PENDING').length;
  const appliedCount = rows.filter((r) => r.status === 'APPLIED' || r.status === 'MODIFIED').length;
  const modifiedCount = rows.filter((r) => r.status === 'MODIFIED').length;
  log(`\nSummary: ${appliedCount} applied, ${pendingCount} pending${modifiedCount ? `, ${modifiedCount} modified` : ''}.`);

  return rows;
};

/**
 * Drop all tables in the database and re-run all migrations from scratch.
 * Refuses to run when NODE_ENV === 'production' unless --force is supplied.
 */
const runFresh = async (
  connection,
  dbName,
  { force = false, dryRun = false, migrationsDir = MIGRATIONS_DIR, log = console.log } = {}
) => {
  if (process.env.NODE_ENV === 'production' && !force) {
    throw new Error(
      'Refusing to run "fresh" in production environment (NODE_ENV=production). Pass --force to override.'
    );
  }

  const [tableRows] = await connection.query(
    `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME ASC`,
    [dbName]
  );
  const tables = tableRows.map((r) => r.TABLE_NAME);

  if (dryRun) {
    log(`[DRY-RUN] Would drop ${tables.length} table(s) in "${dbName}": ${tables.length ? tables.join(', ') : '(none)'}`);
    const files = loadMigrationFiles(migrationsDir);
    log(`[DRY-RUN] Would then run ${files.length} migration(s):`);
    for (const file of files) {
      log(`  -> ${file.filename}`);
    }
    return { droppedTables: tables, executed: [], dryRun: true };
  }

  log(`Dropping ${tables.length} table(s) in "${dbName}"...`);
  await connection.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    for (const table of tables) {
      await connection.query(`DROP TABLE IF EXISTS ${helpers.escapeIdentifier(table)}`);
      log(`  [DROPPED] ${table}`);
    }
  } finally {
    await connection.query('SET FOREIGN_KEY_CHECKS = 1');
  }

  const upResult = await runUp(connection, dbName, { dryRun: false, migrationsDir, log });
  return { droppedTables: tables, ...upResult, dryRun: false };
};

/**
 * Generate a new sequential migration file (.js or .sql) in database/migrations/.
 */
const createMigrationFile = (rawName, { sql = false, migrationsDir = MIGRATIONS_DIR, log = console.log } = {}) => {
  const name = sanitizeMigrationName(rawName);

  if (!fs.existsSync(migrationsDir)) {
    fs.mkdirSync(migrationsDir, { recursive: true });
  }

  const existing = fs.readdirSync(migrationsDir);
  let maxNum = 0;
  for (const filename of existing) {
    const match = filename.match(MIGRATION_FILE_REGEX);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNum) {
        maxNum = num;
      }
    }
  }

  const nextPrefix = String(maxNum + 1).padStart(3, '0');
  const ext = sql ? 'sql' : 'js';
  const filename = `${nextPrefix}_${name}.${ext}`;
  const filePath = path.join(migrationsDir, filename);

  if (fs.existsSync(filePath)) {
    throw new Error(`Migration file already exists: ${filename}`);
  }

  const template = sql
    ? `-- @up
-- Write UP SQL statements below.


-- @down
-- Write DOWN (rollback) SQL statements below.

`
    : `/**
 * Migration: ${nextPrefix}_${name}
 * TODO: Describe what this migration changes.
 */

module.exports = {
  description: '${name.replace(/_/g, ' ')}',

  async up(connection, helpers) {
    // Example:
    // await helpers.addColumnIfNotExists(connection, helpers.dbName, 'komik', 'views', 'INT NOT NULL DEFAULT 0');
  },

  async down(connection, helpers) {
    // Example:
    // await helpers.dropColumnIfExists(connection, helpers.dbName, 'komik', 'views');
  }
};
`;

  fs.writeFileSync(filePath, template, 'utf8');
  log(`Created migration: ${filename}`);
  log(`Path: ${filePath}`);

  return { filename, filePath, version: `${nextPrefix}_${name}`, ext };
};

/**
 * Synchronize MongoDB Mongoose indexes.
 */
const runMongo = async ({ dryRun = false, log = console.log } = {}) => {
  const { syncMongoIndexes } = require('./lib/mongoSync');

  log(dryRun ? '[DRY-RUN] Inspecting MongoDB model indexes...' : 'Synchronizing MongoDB model indexes...');
  const summary = await syncMongoIndexes({ dryRun });

  for (const item of summary) {
    if (dryRun) {
      log(
        `  [INFO] ${item.model} (${item.collection}): ${item.indexes.length} existing index(es), ${item.schemaIndexes} schema index(es)`
      );
    } else {
      const droppedInfo = item.dropped && item.dropped.length > 0 ? `, dropped: ${item.dropped.join(', ')}` : '';
      log(`  [OK] ${item.model} (${item.collection}): [${item.indexes.join(', ')}]${droppedInfo}`);
    }
  }

  log(dryRun ? '[DRY-RUN] MongoDB index inspection complete.' : 'MongoDB index synchronization complete.');
  return summary;
};

/**
 * Run MySQL pending migrations followed by MongoDB index sync.
 */
const runAll = async ({ dryRun = false, log = console.log } = {}) => {
  log('=== Step 1/2: MySQL Migrations ===');
  const { connection, dbName } = await connectMySQL();
  try {
    await withMigrationLock(connection, async () => {
      await runUp(connection, dbName, { dryRun, log });
    });
  } finally {
    await connection.end().catch(() => {});
  }

  log('\n=== Step 2/2: MongoDB Index Sync ===');
  await runMongo({ dryRun, log });
};

/**
 * Print CLI usage help.
 */
const printHelp = (log = console.log) => {
  log(`
AF-Komik V2 - Database Migration CLI

Usage:
  node database/migrate.js <command> [options]
  npm run migrate[:command] [-- options]

Commands:
  up                Run all pending MySQL migrations (default)
  rollback          Roll back the latest batch of MySQL migrations
  status            Show status of all MySQL migrations
  fresh             Drop all MySQL tables and re-run all migrations
  create <name>     Create a new sequential migration file (.js by default)
  mongo             Sync MongoDB Mongoose model indexes
  all               Run MySQL "up" migrations and MongoDB index sync
  help              Show this help message

Options:
  --dry-run         Preview actions without modifying the database
  --step=N          With "rollback": roll back the last N applied migrations
  --all             With "rollback": roll back all applied migrations
  --force           With "fresh": allow running when NODE_ENV=production
  --sql             With "create": generate a .sql file instead of .js
  --help, -h        Show this help message

Examples:
  npm run migrate
  npm run migrate:status
  npm run migrate:up -- --dry-run
  npm run migrate:rollback -- --step=1
  npm run migrate:create -- add_views_column
  npm run migrate:create -- add_views_column --sql
  npm run migrate:mongo -- --dry-run
  npm run migrate:all
`.trim());
};

/**
 * CLI entry point.
 */
const main = async (argv = process.argv.slice(2)) => {
  const { command, args, options } = parseArgs(argv);

  switch (command) {
    case 'help':
      printHelp();
      return;

    case 'create': {
      const rawName = args[0];
      createMigrationFile(rawName, { sql: options.sql });
      return;
    }

    case 'mongo':
      await runMongo({ dryRun: options.dryRun });
      return;

    case 'all':
      await runAll({ dryRun: options.dryRun });
      return;

    case 'status': {
      const { connection, dbName } = await connectMySQL();
      try {
        await runStatus(connection, dbName);
      } finally {
        await connection.end().catch(() => {});
      }
      return;
    }

    case 'up': {
      const { connection, dbName } = await connectMySQL();
      try {
        await withMigrationLock(connection, async () => {
          await runUp(connection, dbName, { dryRun: options.dryRun });
        });
      } finally {
        await connection.end().catch(() => {});
      }
      return;
    }

    case 'rollback': {
      const { connection, dbName } = await connectMySQL();
      try {
        await withMigrationLock(connection, async () => {
          await runRollback(connection, dbName, {
            step: options.step,
            all: options.all,
            dryRun: options.dryRun
          });
        });
      } finally {
        await connection.end().catch(() => {});
      }
      return;
    }

    case 'fresh': {
      const { connection, dbName } = await connectMySQL();
      try {
        await withMigrationLock(connection, async () => {
          await runFresh(connection, dbName, {
            force: options.force,
            dryRun: options.dryRun
          });
        });
      } finally {
        await connection.end().catch(() => {});
      }
      return;
    }

    default:
      throw new Error(`Unknown command: "${command}". Run with --help to see available commands.`);
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(`[ERROR] ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  MIGRATIONS_DIR,
  LOCK_NAME,
  parseArgs,
  sanitizeMigrationName,
  loadMigrationFiles,
  createMigrationFile,
  connectMySQL,
  withMigrationLock,
  ensureMigrationsTable,
  getAppliedMigrations,
  runUp,
  runRollback,
  runStatus,
  runFresh,
  runMongo,
  runAll,
  printHelp,
  main
};
