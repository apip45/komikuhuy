/**
 * ===========================================
 * AF-Komik V2 - MySQL Models Index
 * ===========================================
 *
 * Central export point for all active MySQL models.
 *
 * MySQL is used ONLY for:
 * - Comics (komik)
 * - Chapters (chapter)
 * - Images/Pages (image)
 *
 * DO NOT add user-related data here.
 * User data belongs in MongoDB.
 */

const ComicModel = require('./comic.model');
const ChapterModel = require('./chapter.model');
const ImageModel = require('./image.model');

module.exports = {
  ComicModel,
  ChapterModel,
  ImageModel
};
