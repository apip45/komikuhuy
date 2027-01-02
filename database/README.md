# Database Migrations — AF-Komik V2

Folder ini berisi CLI migration runner untuk mengelola skema **MySQL** (dengan tracking versi, batch rollback, advisory lock, checksum SHA-256, dan helper DDL idempoten) serta sinkronisasi index **MongoDB (Mongoose)**.

File referensi lama (`database/schema.sql` dan `database/migrations/add_status_author.sql`) tetap disimpan apa adanya dan **tidak** dieksekusi oleh runner versi baru. Runner hanya mendeteksi file yang cocok dengan pola `/^\d{3,}_.+\.(js|sql)$/`.

---

## Perintah npm Script

| Perintah | Deskripsi |
|----------|-----------|
| `npm run migrate` | Menjalankan semua migrasi MySQL yang belum dieksekusi (`up`). |
| `npm run migrate:up` | Alias eksplisit untuk menjalankan migrasi pending (`up`). |
| `npm run migrate:rollback` | Rollback batch migrasi MySQL terakhir. |
| `npm run migrate:status` | Menampilkan status setiap migrasi (`APPLIED`, `PENDING`, `MODIFIED`, `MISSING FILE`). |
| `npm run migrate:fresh` | Menghapus semua tabel MySQL lalu menjalankan ulang seluruh migrasi dari awal. |
| `npm run migrate:create -- <nama>` | Membuat file migrasi baru bernomor urut berikutnya (default `.js`). |
| `npm run migrate:mongo` | Menjalankan `syncIndexes()` untuk semua model Mongoose (`User`, `Bookmark`, `ReadingHistory`, `ReadChapter`, `ScraperSchedule`, `ScraperProxyConfig`). |
| `npm run migrate:all` | Menjalankan migrasi MySQL (`up`) lalu sinkronisasi index MongoDB. |

### Flag Tambahan

Gunakan `--` sebelum flag saat memanggil lewat `npm run`:

- `--dry-run`: Pratinjau aksi tanpa mengubah database.
  - Contoh: `npm run migrate:up -- --dry-run`
  - Contoh: `npm run migrate:mongo -- --dry-run`
  - Contoh: `npm run migrate:fresh -- --dry-run`
- `--step=N`: Pada `rollback`, membatalkan `N` migrasi terakhir saja.
  - Contoh: `npm run migrate:rollback -- --step=1`
- `--all`: Pada `rollback`, membatalkan semua migrasi yang sudah diterapkan.
  - Contoh: `npm run migrate:rollback -- --all`
- `--force`: Pada `fresh`, mengizinkan eksekusi saat `NODE_ENV=production`.
  - Contoh: `npm run migrate:fresh -- --force`
- `--sql`: Pada `create`, membuat template file `.sql` alih-alih `.js`.
  - Contoh: `npm run migrate:create -- add_views_column --sql`
- `--help` / `-h`: Menampilkan panduan CLI lengkap.

---

## Struktur Migrasi

### Migrasi Awal
1. `database/migrations/001_create_initial_tables.js` — Membuat tabel `komik`, `chapter`, dan `image` sesuai `database/schema.sql`.
2. `database/migrations/002_add_komik_metadata_columns.js` — Menambahkan kolom `status`, `author`, `comic_type`, `last_scraped`, serta index `idx_status` dan `idx_last_scraped` secara idempoten (sesuai `add_status_author.sql`).
3. `database/migrations/003_add_source_columns.js` — Menambahkan kolom tracking multi-source (`komik.source`, `komik.source_id`, `chapter.source_id`) beserta index-nya.
4. `database/migrations/004_add_filter_and_search_indexes.js` — Menambahkan index filter & pencarian (`idx_comic_type`, `idx_created_at`, `idx_type_status_updated`, dan FULLTEXT `ft_komik_title`).
5. `database/migrations/005_multi_provider_sync.js` — Membuat tabel mapping `komik_source` (`1 komik <-> N provider`), menambahkan kolom `chapter.source` dan `chapter.chapter_number` (`DECIMAL(10,3)`) beserta index (`idx_chapter_komik_source`, `idx_chapter_komik_number`) dan backfill idempoten.

### Format File `.js` (Direkomendasikan)

```js
module.exports = {
  description: 'Add views column to komik',

  async up(connection, helpers) {
    await helpers.addColumnIfNotExists(
      connection,
      helpers.dbName,
      'komik',
      'views',
      'INT NOT NULL DEFAULT 0'
    );
  },

  async down(connection, helpers) {
    await helpers.dropColumnIfExists(
      connection,
      helpers.dbName,
      'komik',
      'views'
    );
  }
};
```

Helper yang tersedia pada parameter `helpers`:
- `dbName`
- `escapeIdentifier(name)`
- `tableExists(connection, dbName, tableName)`
- `columnExists(connection, dbName, tableName, columnName)`
- `indexExists(connection, dbName, tableName, indexName)`
- `addColumnIfNotExists(connection, dbName, tableName, columnName, columnDefinitionSql)`
- `dropColumnIfExists(connection, dbName, tableName, columnName)`
- `addIndexIfNotExists(connection, dbName, tableName, indexName, columnsSql, options)`
- `dropIndexIfExists(connection, dbName, tableName, indexName)`
- `splitSqlStatements(sql)`
- `parseSqlMigration(content)`

### Format File `.sql`

Gunakan marker `-- @up` dan `-- @down`:

```sql
-- @up
ALTER TABLE komik ADD COLUMN views INT NOT NULL DEFAULT 0;

-- @down
ALTER TABLE komik DROP COLUMN views;
```

Jika tidak ada marker `-- @up` / `-- @down`, seluruh isi file dianggap sebagai migrasi `up` tanpa dukungan `rollback`.

---

## Catatan Keamanan

- **Idempotensi pada database yang sudah ada**: Migrasi `001` menggunakan `CREATE TABLE IF NOT EXISTS` dan migrasi `002` memakai `addColumnIfNotExists` / `addIndexIfNotExists`, sehingga aman dijalankan pada database existing.
- **MySQL DDL implicit commit**: Statement DDL (`CREATE TABLE`, `ALTER TABLE`, `DROP TABLE`) melakukan commit otomatis di MySQL dan tidak bisa di-rollback dalam satu transaksi. Selalu tulis migrasi menggunakan helper idempoten.
- **Proteksi `migrate:fresh` di production**: Perintah `migrate:fresh` akan ditolak apabila `NODE_ENV=production` kecuali flag `--force` diberikan secara eksplisit.
- **Advisory lock**: Perintah mutasi MySQL (`up`, `rollback`, `fresh`, `all`) menggunakan `GET_LOCK('af_komik_migrations', 10)` agar tidak bentrok jika dua proses berjalan bersamaan.
- **Checksum tracking**: Setiap migrasi yang berhasil dicatat di tabel `schema_migrations` beserta checksum SHA-256-nya. Hindari mengedit file migrasi yang sudah dijalankan; buat file migrasi baru sebagai gantinya.
