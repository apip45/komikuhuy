/**
 * ===========================================
 * AF-Komik Scraper - Shinigami Provider Bundle
 * ===========================================
 */

const ComicListScraper = require('./comicList.scraper');
const ComicDetailScraper = require('./comicDetail.scraper');
const ChapterScraper = require('./chapter.scraper');
const http = require('./shinigami.http');

module.exports = {
  name: 'shinigami',
  label: 'Shinigami',
  ComicListScraper,
  ComicDetailScraper,
  ChapterScraper,
  http
};
