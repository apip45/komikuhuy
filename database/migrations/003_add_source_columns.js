/**
 * Migration: 003_add_source_columns
 * Adds multi-source tracking columns (source, source_id) and indexes
 * to komik and chapter tables to support multiple scraper providers
 * (e.g., komiku, shinigami).
 */

module.exports = {
  description: 'Add source and source_id columns with indexes to komik and chapter tables',

  async up(connection, helpers) {
    const { dbName, addColumnIfNotExists, addIndexIfNotExists } = helpers;

    // komik.source
    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'source',
      "VARCHAR(50) NOT NULL DEFAULT 'komiku' COMMENT 'Scraper source (e.g., komiku, shinigami)' AFTER comic_type"
    );

    // komik.source_id
    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'source_id',
      "VARCHAR(255) DEFAULT NULL COMMENT 'External ID from scraper source (e.g., Shinigami manga_id UUID)' AFTER source"
    );

    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_source', 'source');
    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_source_id', 'source, source_id');

    // chapter.source_id
    await addColumnIfNotExists(
      connection,
      dbName,
      'chapter',
      'source_id',
      "VARCHAR(255) DEFAULT NULL COMMENT 'External chapter ID from scraper source (e.g., Shinigami chapter_id UUID)' AFTER param"
    );

    await addIndexIfNotExists(connection, dbName, 'chapter', 'idx_chapter_source_id', 'source_id');
  },

  async down(connection, helpers) {
    const { dbName, dropIndexIfExists, dropColumnIfExists } = helpers;

    await dropIndexIfExists(connection, dbName, 'chapter', 'idx_chapter_source_id');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_source_id');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_source');

    await dropColumnIfExists(connection, dbName, 'chapter', 'source_id');
    await dropColumnIfExists(connection, dbName, 'komik', 'source_id');
    await dropColumnIfExists(connection, dbName, 'komik', 'source');
  }
};
