/**
 * ===========================================
 * AF-Komik V2 - MongoDB Index Sync Utility
 * ===========================================
 *
 * Synchronizes Mongoose model indexes for all MongoDB models:
 * - User
 * - Bookmark
 * - ReadingHistory
 * - ReadChapter
 */

const mongoose = require('mongoose');

/**
 * Connect to MongoDB and synchronize indexes for all Mongoose models.
 * Always disconnects cleanly before returning.
 *
 * @param {Object} [options]
 * @param {boolean} [options.dryRun=false] - Inspect schema/existing indexes without mutating
 * @returns {Promise<Array<{ model: string, collection: string, indexes: string[], schemaIndexes?: number, dropped?: string[] }>>}
 */
const syncMongoIndexes = async ({ dryRun = false } = {}) => {
  const mongoUri = process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error('MONGODB_URI is not defined in environment variables');
  }

  const dbName = process.env.MONGODB_DBNAME || 'af-komik-v2';

  await mongoose.connect(mongoUri, {
    dbName,
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000
  });

  try {
    const models = require('../../models/mongo');
    const summary = [];

    for (const [modelName, Model] of Object.entries(models)) {
      if (!Model || typeof Model.syncIndexes !== 'function') {
        continue;
      }

      const collectionName = Model.collection.name;

      if (dryRun) {
        let existingIndexes = [];
        try {
          const rawIndexes = await Model.collection.listIndexes().toArray();
          existingIndexes = rawIndexes.map((idx) => idx.name);
        } catch (err) {
          // NamespaceNotFound (collection does not exist yet)
          if (err.code !== 26 && err.codeName !== 'NamespaceNotFound') {
            throw err;
          }
        }

        const schemaIndexCount = Model.schema.indexes().length;
        summary.push({
          model: modelName,
          collection: collectionName,
          indexes: existingIndexes,
          schemaIndexes: schemaIndexCount
        });
        continue;
      }

      const dropped = await Model.syncIndexes();
      const rawIndexes = await Model.collection.listIndexes().toArray();
      summary.push({
        model: modelName,
        collection: collectionName,
        indexes: rawIndexes.map((idx) => idx.name),
        dropped: Array.isArray(dropped) ? dropped : []
      });
    }

    return summary;
  } finally {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
};

module.exports = {
  syncMongoIndexes
};
