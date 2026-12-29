/**
 * Migration: 001_create_initial_tables
 * Creates base MySQL tables: komik, chapter, and image
 * matching database/schema.sql.
 */

module.exports = {
  description: 'Create initial komik, chapter, and image tables',

  async up(connection) {
    await connection.query(`
      CREATE TABLE IF NOT EXISTS komik (
        id INT AUTO_INCREMENT PRIMARY KEY COMMENT 'Unique comic identifier',
        param VARCHAR(255) NOT NULL UNIQUE COMMENT 'URL-friendly slug (e.g., one-piece)',
        title VARCHAR(500) NOT NULL COMMENT 'Comic title for display',
        thumbnail VARCHAR(1000) COMMENT 'URL to cover image',
        description TEXT COMMENT 'Short description for cards/lists',
        synopsis TEXT COMMENT 'Full story synopsis for detail page',
        genres JSON COMMENT 'Array of genre strings, e.g., ["Action", "Adventure"]',
        latest_chapter VARCHAR(50) COMMENT 'Latest chapter label (e.g., "Chapter 1100")',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP COMMENT 'Record creation time',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP COMMENT 'Last update time',

        INDEX idx_param (param),
        INDEX idx_title (title(100)),
        INDEX idx_updated (updated_at),
        INDEX idx_latest_chapter (latest_chapter)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Stores comic series metadata and information'
    `);

    await connection.query(`
      CREATE TABLE IF NOT EXISTS chapter (
        id INT AUTO_INCREMENT PRIMARY KEY COMMENT 'Unique chapter identifier',
        komik_id INT NOT NULL COMMENT 'Foreign key to komik table',
        param VARCHAR(255) NOT NULL COMMENT 'URL-friendly slug (e.g., chapter-1100)',
        chapter_label VARCHAR(100) NOT NULL COMMENT 'Display label (e.g., "Chapter 1100")',
        release_date TIMESTAMP NULL COMMENT 'Chapter release/scrape date',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP COMMENT 'Record creation time',

        CONSTRAINT fk_chapter_komik
          FOREIGN KEY (komik_id) REFERENCES komik(id)
          ON DELETE CASCADE ON UPDATE CASCADE,

        UNIQUE KEY uk_komik_chapter_param (komik_id, param),

        INDEX idx_komik_id (komik_id),
        INDEX idx_param (param),
        INDEX idx_release_date (release_date)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Stores chapter information for each comic'
    `);

    await connection.query(`
      CREATE TABLE IF NOT EXISTS image (
        id INT AUTO_INCREMENT PRIMARY KEY COMMENT 'Unique image identifier',
        chapter_id INT NOT NULL COMMENT 'Foreign key to chapter table',
        page_number INT NOT NULL COMMENT 'Sequential page number within chapter',
        image_url VARCHAR(1000) NOT NULL COMMENT 'URL to the page image',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP COMMENT 'Record creation time',

        CONSTRAINT fk_image_chapter
          FOREIGN KEY (chapter_id) REFERENCES chapter(id)
          ON DELETE CASCADE ON UPDATE CASCADE,

        UNIQUE KEY uk_chapter_page (chapter_id, page_number),

        INDEX idx_chapter_id (chapter_id),
        INDEX idx_page_number (page_number)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      COMMENT='Stores page images for each chapter'
    `);
  },

  async down(connection) {
    // Drop in FK-safe reverse order
    await connection.query('DROP TABLE IF EXISTS image');
    await connection.query('DROP TABLE IF EXISTS chapter');
    await connection.query('DROP TABLE IF EXISTS komik');
  }
};
