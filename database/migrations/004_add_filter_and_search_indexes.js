/**
 * Migration: 004_add_filter_and_search_indexes
 * Adds composite, sorting, filter, and FULLTEXT indexes on komik table
 * to speed up /comics search, type/status filtering, and sort queries.
 */

module.exports = {
  description: 'Add comic_type, created_at, composite filter/sort, and FULLTEXT title indexes on komik',

  async up(connection, helpers) {
    const { dbName, addIndexIfNotExists } = helpers;

    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_comic_type', 'comic_type');
    await addIndexIfNotExists(connection, dbName, 'komik', 'idx_created_at', 'created_at');
    await addIndexIfNotExists(
      connection,
      dbName,
      'komik',
      'idx_type_status_updated',
      'comic_type, status, updated_at'
    );
    await addIndexIfNotExists(connection, dbName, 'komik', 'ft_komik_title', 'title', {
      fulltext: true
    });
  },

  async down(connection, helpers) {
    const { dbName, dropIndexIfExists } = helpers;

    await dropIndexIfExists(connection, dbName, 'komik', 'ft_komik_title');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_type_status_updated');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_created_at');
    await dropIndexIfExists(connection, dbName, 'komik', 'idx_comic_type');
  }
};
