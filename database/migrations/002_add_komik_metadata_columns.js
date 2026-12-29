/**
 * Migration: 002_add_komik_metadata_columns
 * Idempotently adds status, author, comic_type, last_scraped columns
 * and their indexes to the komik table (matching add_status_author.sql).
 */

module.exports = {
  description: 'Add status, author, comic_type, and last_scraped columns with indexes to komik',

  async up(connection, helpers) {
    const { dbName, addColumnIfNotExists, addIndexIfNotExists } = helpers;

    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'status',
      "ENUM('Ongoing', 'Completed', 'Hiatus', 'Dropped') DEFAULT 'Ongoing' COMMENT 'Publication status of the comic' AFTER latest_chapter"
    );

    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'author',
      "VARCHAR(255) DEFAULT NULL COMMENT 'Author/Artist name' AFTER status"
    );

    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'comic_type',
      "ENUM('Manga', 'Manhwa', 'Manhua', 'Webtoon', 'Other') DEFAULT 'Manga' COMMENT 'Type of comic (origin-based)' AFTER author"
    );

    await addColumnIfNotExists(
      connection,
      dbName,
      'komik',
      'last_scraped',
      "TIMESTAMP DEFAULT NULL COMMENT 'When this comic was last fully scraped for updates' AFTER comic_type"
    );

    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_status', 'status');
    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_last_scraped', 'last_scraped');
  },

  async down(connection, helpers) {
    const { dbName, dropIndexIfExists, dropColumnIfExists } = helpers;

    await dropIndexIfExists(connection, dbName, 'komik', 'idx_last_scraped');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_status');

    await dropColumnIfExists(connection, dbName, 'komik', 'last_scraped');
    await dropColumnIfExists(connection, dbName, 'komik', 'comic_type');
    await dropColumnIfExists(connection, dbName, 'komik', 'author');
    await dropColumnIfExists(connection, dbName, 'komik', 'status');
  }
};
