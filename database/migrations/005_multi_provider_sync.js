/**
 * Migration: 005_multi_provider_sync
 * Adds the `komik_source` multi-provider mapping table plus `chapter.source`
 * and `chapter.chapter_number` columns with idempotent backfill so one comic
 * can be updated safely from multiple providers (e.g., komiku & shinigami)
 * without duplicating chapters or losing the original primary provider.
 */

const MAX_CHAPTER_NUMBER = 10000000; // Fits DECIMAL(10,3) (< 10^7)
const SELECT_BATCH_SIZE = 1000;
const UPDATE_BATCH_SIZE = 200;

/**
 * Extract canonical numeric chapter number suitable for DECIMAL(10,3).
 * Returns null for non-numeric or out-of-range labels/params (e.g. "Prologue").
 *
 * @param {string|null|undefined} chapterLabel
 * @param {string|null|undefined} [chapterParam='']
 * @returns {number|null}
 */
const extractChapterNumber = (chapterLabel, chapterParam = '') => {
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

module.exports = {
  description: 'Add komik_source multi-provider mapping table and chapter.source / chapter.chapter_number columns with backfill',
  extractChapterNumber,

  async up(connection, helpers) {
    const { dbName, addColumnIfNotExists, addIndexIfNotExists } = helpers;

    // 1. Multi-provider mapping table (1 comic <-> N providers)
    await connection.query(`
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

    // 2. Track per-chapter provider origin and canonical numeric chapter number
    await addColumnIfNotExists(
      connection,
      dbName,
      'chapter',
      'source',
      "VARCHAR(50) DEFAULT NULL COMMENT 'Provider that supplied this chapter (e.g., komiku, shinigami)' AFTER source_id"
    );

    await addColumnIfNotExists(
      connection,
      dbName,
      'chapter',
      'chapter_number',
      "DECIMAL(10,3) DEFAULT NULL COMMENT 'Canonical numeric chapter number for cross-provider dedupe' AFTER chapter_label"
    );

    await addIndexIfNotExists(connection, dbName, 'chapter', 'idx_chapter_komik_source', 'komik_id, source');
    await addIndexIfNotExists(connection, dbName, 'chapter', 'idx_chapter_komik_number', 'komik_id, chapter_number');

    // 3. Idempotent backfill of komik_source from existing komik rows
    await connection.query(`
      INSERT IGNORE INTO komik_source (komik_id, source, source_id, is_primary, last_synced_at)
      SELECT
        id,
        COALESCE(NULLIF(TRIM(source), ''), 'komiku'),
        COALESCE(NULLIF(TRIM(source_id), ''), param),
        1,
        COALESCE(last_scraped, updated_at, created_at)
      FROM komik
    `);

    // 4. Idempotent backfill of chapter.source from parent komik.source
    await connection.query(`
      UPDATE chapter c
      INNER JOIN komik k ON k.id = c.komik_id
      SET c.source = COALESCE(NULLIF(TRIM(k.source), ''), 'komiku')
      WHERE c.source IS NULL
    `);

    // 5. Chunked backfill of chapter.chapter_number (cursor by id > lastId)
    let lastId = 0;
    while (true) {
      const [rows] = await connection.query(
        'SELECT id, chapter_label, param FROM chapter WHERE chapter_number IS NULL AND id > ? ORDER BY id ASC LIMIT ?',
        [lastId, SELECT_BATCH_SIZE]
      );

      if (!Array.isArray(rows) || rows.length === 0) {
        break;
      }

      const updates = [];
      for (const row of rows) {
        const num = extractChapterNumber(row.chapter_label, row.param);
        if (num !== null) {
          updates.push({ id: row.id, num });
        }
      }

      for (let i = 0; i < updates.length; i += UPDATE_BATCH_SIZE) {
        const chunk = updates.slice(i, i + UPDATE_BATCH_SIZE);
        const caseClauses = chunk.map(() => 'WHEN ? THEN ?').join(' ');
        const idsPlaceholder = chunk.map(() => '?').join(', ');
        const params = [];
        for (const item of chunk) {
          params.push(item.id, item.num);
        }
        for (const item of chunk) {
          params.push(item.id);
        }

        await connection.query(
          `UPDATE chapter SET chapter_number = CASE id ${caseClauses} END WHERE id IN (${idsPlaceholder})`,
          params
        );
      }

      lastId = rows[rows.length - 1].id;
      if (rows.length < SELECT_BATCH_SIZE) {
        break;
      }
    }
  },

  async down(connection, helpers) {
    const { dbName, dropIndexIfExists, dropColumnIfExists } = helpers;

    await dropIndexIfExists(connection, dbName, 'chapter', 'idx_chapter_komik_number');
    await dropIndexIfExists(connection, dbName, 'chapter', 'idx_chapter_komik_source');
    await dropColumnIfExists(connection, dbName, 'chapter', 'chapter_number');
    await dropColumnIfExists(connection, dbName, 'chapter', 'source');
    await connection.query('DROP TABLE IF EXISTS komik_source');
  }
};
