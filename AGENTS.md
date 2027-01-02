# AGENTS.md — AF-Komik V2 (`komikuhuy`)

Panduan ringkas dan praktis untuk AI coding agents dan developer saat melakukan perubahan (*vibe coding*) pada repository **AF-Komik V2**.

---

## 1. Project Overview & Tech Stack

- **Runtime**: Node.js `>= 18.0.0` (**CommonJS** — gunakan `require` / `module.exports`, bukan ES modules).
- **Web Framework**: Express `^4.18.2`
- **View Engine**: EJS `^3.1.9` + `express-ejs-layouts` (`views/layouts/main.ejs`, `admin.ejs`, `reader.ejs`)
- **Dual Database**:
  - **MySQL** (`mysql2/promise`): konten komik saja (`komik`, `chapter`, `image`, `komik_source`, `schema_migrations`)
  - **MongoDB** (`mongoose` + `connect-mongo`): data user, session, bookmark, riwayat baca, read chapters, `ScraperSchedule` (jadwal & riwayat periodic scraper), dan `ScraperProxyConfig` (konfigurasi proxy Webshare Free)
- **Auth & Security**: Session-based auth (cookie `af.sid`, disimpan di MongoDB collection `sessions`), password hashing `bcrypt` (12 salt rounds)
- **Caching**: 3-tier in-memory cache (`node-cache`) dioptimalkan untuk VPS RAM 1GB
- **Logging**: `pino` + `pino-http` + `pino-roll` (+ `pino-pretty` di dev) melalui wrapper `utils/smartLogger.js` dan korelasi `AsyncLocalStorage` (`utils/requestContext.js`)
- **Scraper**: Program CLI terpisah di `scraper/` (`axios`, `cheerio`, `mysql2`, `dotenv`) dengan Full Scraper multi-cabang berbasis Dynamic Page Queue (`queue`, default `2`, max `5` via `SCRAPER_MAX_BRANCHES`), 4-lapis anti-skip, dan proxy pool Webshare Free opsional (`services/scraperProxyService.js`, default `OFF`); dijadwalkan secara opsional oleh periodic scheduler berbasis `croner` (`services/scraperSchedulerService.js` + `services/scraperRunnerService.js`, default nonaktif, jadwal default `daily` `07:00 WIB`, sumber default `shinigami`)

---

## 2. Architecture & Directory Map

```text
app.js                         # Entry point Express (load dotenv, connect Mongo + MySQL, session, routes, error handlers)
ecosystem.config.js            # Konfigurasi PM2 single-instance (fork) khusus VPS RAM 1GB
config/
  mongo.js                     # Koneksi Mongoose ke MongoDB
  mysql.js                     # Connection pool mysql2/promise (pool, query, transaction)
  session.js                   # Konfigurasi express-session + connect-mongo (cookie name: af.sid)
  cache.js                     # CacheManager 3-tier (HOT / WARM / COLD) + health monitor
  logger.js                    # Base Pino logger (NDJSON, redaction, pino-roll rotation, pino-pretty dev)
controllers/
  indexController.js           # Homepage
  authController.js            # Auth web + API + profile
  comicController.js           # List/detail/search komik (web + API)
  chapterController.js         # Reader chapter (web + API)
  bookmarkController.js        # Bookmark (web + API)
  historyController.js         # Reading history (web + API)
  readChapterController.js     # Track chapter yang sudah dibaca (API)
  admin/                       # Admin dashboard, user management, comic management/override, cache control, scraper control
routes/
  index.js, auth.routes.js, comic.routes.js, user.routes.js, admin.routes.js
  api/                         # REST API: auth, comic, user, readChapter, admin, health
middlewares/
  index.js                     # Export pusat: auth/role, requestContextMiddleware, httpLoggerMiddleware, securityHeaders, compressionMiddleware, rate limiters
models/
  mysql/                       # Gunakan: comic.model.js, chapter.model.js, image.model.js
  mongo/                       # Export pusat di index.js: User, Bookmark, ReadingHistory, ReadChapter, ScraperSchedule, ScraperProxyConfig
services/
  cacheService.js              # High-level cache wrapper (getOrFetch, key builders, invalidate*)
  statsService.js              # Statistik DB cepat (information_schema + cache)
  scraperProxyService.js       # Pengaturan proxy Webshare Free, masking kredensial, health-check, runtime file
  scraperRunnerService.js      # Single-job mutex, sequential multi-source spawn, exit code 2 halt, cleanup runtime file
  scraperSchedulerService.js   # Scheduler periodic berbasis croner (daily/every_hours/every_minutes/cron)
utils/
  apiResponse.js               # Standard JSON response helpers (ok, created, badRequest, dll.)
  requestContext.js            # AsyncLocalStorage context untuk reqId/userId/username
  smartLogger.js               # Adapter Pino backward-compatible (debug/info/warn/error/fatal/http/audit/child/flush)
  statsCache.js                # Helper cache untuk statsService
views/
  layouts/                     # main.ejs, admin.ejs, reader.ejs
  pages/                       # Halaman publik + pages/admin/*
  partials/                    # navbar.ejs, footer.ejs
database/
  migrate.js                   # CLI migration runner (MySQL + Mongo index sync)
  lib/migrationHelpers.js      # Helper DDL idempoten + SQL statement splitter/parser
  lib/mongoSync.js             # syncIndexes() untuk semua model Mongoose
  migrations/                  # File migrasi berversi: /^\d{3,}_.+\.(js|sql)$/
  schema.sql                   # Referensi skema awal (legacy, jangan dihapus)
  README.md                    # Dokumentasi lengkap migrasi
scripts/                       # Utility scripts (setup-server.sh untuk Ubuntu + MariaDB + PM2 + Caddy)
scraper/                       # CLI scraper mandiri (JANGAN di-import ke Express server)
docs/                          # Dokumentasi implementasi historis
```

---

## 3. Database Rules (CRITICAL)

### Pemisahan Database
- **MySQL** hanya untuk konten komik: `komik`, `chapter`, `image`, `komik_source` (dan tabel tracking `schema_migrations`).
- **MongoDB** hanya untuk data pengguna & operasional: `User`, `Bookmark`, `ReadingHistory`, `ReadChapter`, `ScraperSchedule` (`scraper_schedules`), `ScraperProxyConfig` (`scraper_proxy_configs`), serta collection `sessions`.
- **Jangan** menyimpan data user di MySQL atau data konten komik di MongoDB.

### Aturan Referensi Cross-Database
- `Bookmark` & `ReadingHistory` menyimpan **URL slug** dari MySQL (`comicParam`, `chapterParam` — lowercase, trimmed), **bukan** numeric ID.
- `ReadChapter` (collection `read_chapters`) menyimpan **numeric ID** MySQL (`comicId`, `chapterId`).
- Pertahankan konsistensi ini saat menambah fitur terkait bookmark, history, atau status baca.

### Aturan Multi-Provider Sync & Override (Migrasi `005_multi_provider_sync.js`)
- Pencocokan komik lintas provider menggunakan **exact slug (`komik.param`)** atau tabel mapping `komik_source` (tanpa fuzzy title matching); slug yang berbeda antar provider ditautkan manual lewat `/admin/comics/:param`.
- Provider pertama yang melakukan insert tetap menjadi **primary** (`komik.source`, `komik_source.is_primary = 1`). Provider secondary hanya mengisi metadata kosong dan menaikkan `latest_chapter` bila lebih tinggi secara numerik.
- Deduplikasi chapter lintas provider memakai `chapter.chapter_number` (`DECIMAL(10,3)`), `source_id`, dan `param`; setiap chapter dicatat asalnya di `chapter.source`.
- Override/recovery (`override-comic.js` / `override-provider.js`) wajib menjaga integritas lintas DB (**jangan** menghapus `komik`/`chapter` ID/param) dan menerapkan **Scrape-Before-Delete** in-place.
### Alur Migrasi Database
- Selalu buat perubahan skema lewat `npm run migrate:create -- <nama_snake_case>` (default `.js`; tambahkan `--sql` untuk template `.sql`).
- Runner hanya membaca file yang cocok dengan pola `/^\d{3,}_.+\.(js|sql)$/`.
- Gunakan helper idempoten dari `database/lib/migrationHelpers.js` (`addColumnIfNotExists`, `dropColumnIfExists`, `addIndexIfNotExists`, `dropIndexIfExists`, `escapeIdentifier`, dll.).
- **MySQL DDL melakukan implicit commit** (`CREATE TABLE`, `ALTER TABLE`, `DROP TABLE` tidak bisa di-rollback lewat transaksi). Hindari mengandalkan transaksi untuk rollback DDL.
- Jangan mengedit file migrasi yang sudah dijalankan di database karena checksum SHA-256 dicatat di `schema_migrations`. Buat file migrasi baru sebagai gantinya.
- Untuk detail lengkap, lihat [database/README.md](database/README.md).

---

## 4. Commands Cheat Sheet

### Server
```bash
npm start            # Jalankan server (node app.js)
npm run dev          # Development mode dengan nodemon
sudo ./scripts/setup-server.sh --domain komik.example.com  # Setup awal Ubuntu (Node + MariaDB + PM2 + Caddy, tanpa Mongo lokal)
```

### Database Migrations
```bash
npm run migrate                         # Jalankan semua migrasi MySQL pending (up)
npm run migrate:up -- --dry-run         # Preview migrasi pending tanpa mengubah DB
npm run migrate:status                  # Cek status (APPLIED / PENDING / MODIFIED / MISSING FILE)
npm run migrate:rollback                # Rollback batch migrasi terakhir
npm run migrate:rollback -- --step=1    # Rollback N migrasi terakhir
npm run migrate:rollback -- --all       # Rollback semua migrasi yang diterapkan
npm run migrate:fresh                   # Drop semua tabel & migrate ulang (ditolak jika NODE_ENV=production tanpa --force)
npm run migrate:fresh -- --force        # Override guard production (HATI-HATI)
npm run migrate:create -- add_views     # Buat file migrasi .js bernomor urut berikutnya
npm run migrate:create -- add_views --sql  # Buat file migrasi .sql dengan marker -- @up / -- @down
npm run migrate:mongo                   # Sync index Mongoose untuk semua model MongoDB
npm run migrate:mongo -- --dry-run      # Inspeksi index MongoDB tanpa mutasi
npm run migrate:all                     # Jalankan MySQL up + MongoDB index sync
```

### Scraper (Standalone CLI — jalankan dari folder `scraper/`)
```bash
# Default source: komiku (tambah --source shinigami untuk Shinigami API)
node scraper/scrap-all.js [--source komiku|shinigami] [--branches N|--proxy-mode MODE|--proxy-file FILE|--retry-failed] [--resume|--reset|--start-page N|--end-page N|--skip-images|--dry-run]
node scraper/scrap-latest.js [--source komiku|shinigami] [--pages N|--limit N|--skip-images|--proxy-mode MODE|--proxy-file FILE|--dry-run]
node scraper/scrap-single.js [--source komiku|shinigami] <comic-param-or-uuid-or-title> [--skip-images|--skip-chapters|--proxy-mode MODE|--proxy-file FILE|--dry-run]
node scraper/fix-chapters.js [--source all|komiku|shinigami] [--comic <param>|--limit N|--skip-images|--proxy-mode MODE|--proxy-file FILE|--dry-run]
node scraper/override-comic.js <comic-param> --source komiku|shinigami [--source-id ID|--mode selective|full-replace|--fields CSV|--chapters SCOPE|--chapter-list SPEC|--switch-primary|--no-switch-primary|--skip-images|--proxy-mode MODE|--proxy-file FILE|--dry-run|--json]
node scraper/override-provider.js --from <broken> --to <healthy> [--mode full-replace|selective|--fields CSV|--chapters SCOPE|--switch-primary|--no-switch-primary|--skip-images|--limit N|--resume|--reset|--retry-failed|--retry-unmatched|--proxy-mode MODE|--proxy-file FILE|--dry-run|--json]
```
- **Multi-source tracking**: Migrasi `database/migrations/003_add_source_columns.js` menambahkan `komik.source`, `komik.source_id`, dan `chapter.source_id`. Migrasi `database/migrations/005_multi_provider_sync.js` menambahkan `komik_source`, `chapter.source`, dan `chapter.chapter_number` (`DECIMAL(10,3)`) beserta backfill idempoten. Progress file dipisah (`progress-full.json` untuk Komiku, `progress-full-shinigami.json` untuk Shinigami, `progress-override-<from>-to-<to>.json` untuk bulk override).
- **Admin Comic Management & Override**: Dikelola via `/admin/comics` & `/admin/comics/:param` atau API `/api/admin/comics` (`GET`, `GET /:param`, `PUT /:param`, `POST /:param/sources`, `DELETE /:param/sources/:source`, `POST /:param/override/preview`, `POST /:param/override`, `GET /bulk-override/status`, `POST /bulk-override`).
- **Multi-Branch Full Scraper & Proxy Webshare Free**: Full Scraper menggunakan antrian dinamis `queue`, default `2` cabang / maksimal `5` cabang (`SCRAPER_MAX_BRANCHES`). Pool proxy Webshare Free (default `OFF`, 5 mode: `off`/`per_branch`/`shared_group`/`single_shared`/`rotate`) berlaku untuk **seluruh scraper** (`scrap-all`, `scrap-latest`, `scrap-single`, `fix-chapters`, `override-comic`, `override-provider`, dan Periodic Auto-Scraper). Dikelola via `/admin/scraper` atau API `GET/PUT /api/admin/scraper/proxies`, `POST /api/admin/scraper/proxies/sync-webshare`, dan `POST /api/admin/scraper/proxies/test`. Saat seluruh proxy habis/terblokir, scraper melakukan graceful halt (exit code `2` / `paused_proxy_exhausted`) tanpa fallback diam-diam ke IP server.
- **Periodic Auto-Scraper**: Diatur lewat `/admin/scraper` (atau `GET/PUT /api/admin/scraper/schedule`, `POST /api/admin/scraper/schedule/toggle`, `POST /api/admin/scraper/schedule/run-now`). Default nonaktif (`daily` pukul `07:00 WIB`, source `shinigami`, interval minimum `15` menit untuk mode `every_minutes` dan custom `cron`).
- **Env var Komiku v2 (`komiku.to`, API-first + fallback SSR HTML)**: `KOMIKU_BASE_URL` (default `https://komiku.to`).
- **Env var opsional Shinigami**: `SHINIGAMI_BASE_URL`, `SHINIGAMI_API_URL`, `SHINIGAMI_IMAGE_BASE_URL`, `CF_CLEARANCE`.
- **Env var global scraper HTTP**: `SCRAPER_USER_AGENT` (berlaku untuk Komiku, Shinigami, Full Multi-Branch, dan Proxy Test; selalu diprioritaskan di atas rotasi UA cabang bila diisi).

### Script Pengujian yang Ada
```bash
node test-cache.js
node test-all-caches.js
node test-comic-cache.js
node test-chapter-cache.js
node test-comic-list-cache.js
node test-genres-cache.js
node test-homepage-cache.js
node test-smart-logger.js
node test-smart-logger-edge-cases.js
node test-smart-logger-production.js
```

---

## 5. Coding Conventions & Patterns

- **CommonJS only**: Gunakan `require()` dan `module.exports`.
- **MySQL queries**: Selalu gunakan prepared statements (`?`) melalui `config/mysql.js` (`query`, `transaction`). Jangan interpolasi input user langsung ke SQL.
- **API response format**: Gunakan helper dari `utils/apiResponse.js` (`ok`, `created`, `badRequest`, `unauthorized`, `forbidden`, `notFound`, `conflict`, `serverError`) agar format selalu seragam:
  ```json
  { "status": "success" | "error", "message": "...", "data": null | {} }
  ```
- **Auth & Role middlewares**: Import dari `middlewares/index.js`. Bedakan varian **Web** (`isAuthenticated`, `isAdmin`, `hasRole` → redirect/render) dan **API** (`isAuthenticatedAPI`, `isAdminAPI`, `hasRoleAPI` → JSON 401/403).
- **Logging**:
  - Di kode server/Express: gunakan `utils/smartLogger.js` (`debug`/`info`/`warn`/`error`/`fatal`/`http`/`audit`), dan **jangan** import `config/logger.js` langsung.
  - Event keamanan/admin sensitif (auth, manajemen user, kontrol scraper, rate limit, download log) dicatat via `logger.audit(event, meta)` tanpa password/secret.
  - Di script CLI mandiri (seperti `database/migrate.js`): tetap **jangan** import `utils/smartLogger.js` agar tidak menginisialisasi transport file `pino-roll`.
- **Caching (budget VPS 1GB RAM)**:
  - Tier di `config/cache.js`: `HOT` (30m TTL, max 30 keys), `WARM` (30m TTL, max 100 keys), `COLD` (24h TTL, max 100 keys). Item > ~500KB otomatis di-skip.
  - Gunakan `cacheService.getOrFetch(key, fetchFn, tier, ttl)` dan key builder bawaan (`comicKey`, `comicDetailKey`, `chapterKey`, `comicListKey`, `genresKey`, `homepageKey`).
  - Saat data komik/chapter berubah, panggil `cacheService.invalidateComic(...)`, `cacheService.invalidateChapter(...)`, `cacheService.invalidateHomepage()`, atau `statsService.invalidateCache()`.
  - Cache bisa dimatikan saat debugging via `CACHE_ENABLED=false`.
- **Views**: Gunakan EJS dengan layout dari `views/layouts/` (`main.ejs`, `admin.ejs`, `reader.ejs`). Setting `layout extractScripts` dan `layout extractStyles` aktif di `app.js`.
- **Environment variables**: Lihat `.env.example` untuk daftar env var (`NODE_ENV`, `PORT`, `MONGODB_URI`, `MONGODB_DBNAME`, `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`, `SESSION_SECRET`, `SESSION_MAX_AGE`, `COOKIE_SECURE`, `CACHE_ENABLED`, `KOMIKU_BASE_URL`, `SHINIGAMI_BASE_URL`, `SHINIGAMI_API_URL`, `SHINIGAMI_IMAGE_BASE_URL`, `CF_CLEARANCE`, `SCRAPER_USER_AGENT`, `LOG_LEVEL`, `LOG_DIR`, `LOG_MAX_SIZE`, `LOG_RETENTION_DAYS`, `LOG_ERROR_RETENTION_DAYS`, `SLOW_QUERY_MS`, `SCRAPER_SCHEDULER_ENABLED`, `SCRAPER_DEFAULT_TIMEZONE`, `SCRAPER_DEFAULT_TIME`, `SCRAPER_DEFAULT_TIMEOUT_MINUTES`, `SCRAPER_MAX_BRANCHES`, `SCRAPER_DEFAULT_BRANCHES`, `SCRAPER_DB_POOL_LIMIT`). **Jangan pernah** commit atau menampilkan isi `.env`.

---

## 6. Known Gotchas & Legacy Files (Do Not Use)

- **Active MySQL models**: Gunakan `models/mysql/comic.model.js`, `chapter.model.js`, dan `image.model.js` (atau impor terpusat `{ ComicModel, ChapterModel, ImageModel }` dari `models/mysql/index.js`). Stub lama `Comic.js`, `Chapter.js`, `Page.js` dan `scripts/maintenance.js` sudah dihapus.
- **`database/schema.sql` & `database/migrations/add_status_author.sql`**: File referensi lama. Tetap biarkan ada karena dirujuk dokumentasi lama; runner migrasi berversi otomatis mengabaikannya.
- **`scraper/`**: Program CLI terpisah dengan `package.json` dan `config/db.js` sendiri. Jangan pernah meng-import file dari `scraper/` langsung ke runtime Express app.

---

## 7. Vibe Coding Checklist

Sebelum mengakhiri perubahan:
1. Jalankan `node -c <file.js>` untuk memastikan tidak ada syntax error pada file yang diubah/dibuat.
2. Jika mengubah skema database, buat migrasi baru via `npm run migrate:create -- <nama>`, uji dengan `--dry-run`, dan pastikan mendukung `down()` (rollback).
3. Jika mengubah query/mutasi komik atau chapter, pastikan invalidasi cache (`cacheService.invalidate*` / `statsService.invalidateCache()`) tetap sesuai.
4. Jika menambah endpoint API baru, gunakan `utils/apiResponse.js` dan middleware `*API` dari `middlewares/index.js`.
5. Pastikan tidak ada secret / isi `.env` yang ikut berubah atau ter-commit (`git status -s`).
