# Arsitektur Sistem — AF-Komik V2

Dokumen ini menjelaskan rancangan teknis **AF-Komik V2** sesuai implementasi aktif pada codebase.

---

## 1. Gambaran Umum

```text
Browser / Mobile Client
        │
        ▼ (HTTPS)
     Caddy Reverse Proxy (auto SSL, zstd/gzip)
        │
        ▼ (http://127.0.0.1:3000)
   Express.js Server (PM2: 1 instance fork, RAM limit 380 MB)
     ├── Middlewares: requestContext (X-Request-Id), securityHeaders,
     │                compression, rateLimit, pino-http, session (af.sid)
     ├── Web Routes (EJS + express-ejs-layouts)
     ├── REST API Routes (/api/*, standar JSON { status, message, data })
     ├── Services: cacheService (3-tier), statsService,
     │             scraperRunnerService, scraperSchedulerService, scraperProxyService
     │
     ├──▶ MariaDB / MySQL   : konten komik (komik, chapter, image, schema_migrations)
     └──▶ MongoDB Atlas     : user, session, bookmark, history, read chapters, jadwal & proxy scraper

Standalone CLI Scraper (scraper/ — TIDAK di-import ke Express runtime)
     └──▶ Spawned via child_process oleh scraperRunnerService (global mutex + watchdog)
          └──▶ Menulis konten komik hanya ke MariaDB / MySQL
```

---

## 2. Pemisahan Dual Database (CRITICAL)

### MariaDB / MySQL — Konten Komik
| Tabel | Deskripsi |
|-------|-----------|
| `komik` | Metadata komik (`param` unique slug, `title`, `thumbnail`, `synopsis`, `genres` JSON, `status`, `author`, `comic_type`, `source`, `source_id`, `latest_chapter`, `last_scraped`) |
| `chapter` | Daftar chapter per komik (`komik_id` FK, `param`, `source_id`, `chapter_label`, `release_date`) |
| `image` | URL gambar per halaman chapter (`chapter_id` FK, `page_number`, `image_url`) |
| `schema_migrations` | Tracking versi migrasi, batch rollback, dan checksum SHA-256 |

### MongoDB Atlas — Data Pengguna & Operasional
| Collection | Model Mongoose | Deskripsi |
|------------|----------------|-----------|
| `users` | `User` | Akun pengguna, role (`user` / `admin`), password `bcrypt` (12 rounds) |
| `sessions` | `connect-mongo` | Penyimpanan session server-side (cookie `af.sid`) |
| `bookmarks` | `Bookmark` | Daftar komik favorit pengguna |
| `readinghistories` | `ReadingHistory` | Riwayat baca terakhir pengguna |
| `read_chapters` | `ReadChapter` | Penanda chapter yang sudah dibaca |
| `scraper_schedules` | `ScraperSchedule` | Konfigurasi & 20 riwayat terakhir periodic auto-scraper |
| `scraper_proxy_configs` | `ScraperProxyConfig` | Konfigurasi & daftar proxy Webshare Free untuk Full Scraper |

### Aturan Referensi Cross-Database
- `Bookmark` dan `ReadingHistory` menyimpan **URL slug** dari MySQL (`comicParam`, `chapterParam` — lowercase, trimmed), bukan numeric ID.
- `ReadChapter` menyimpan **numeric ID** dari MySQL (`comicId`, `chapterId`).

---

## 3. Caching 3-Tier In-Memory (VPS RAM 1 GB)

Dikelola melalui `config/cache.js` dan wrapper `services/cacheService.js` menggunakan `node-cache`:

| Tier | TTL Default | Max Keys | Contoh Data |
|------|-------------|----------|-------------|
| `HOT` | 30 menit | 30 | Genres, statistik ringkas |
| `WARM` | 30 menit | 100 | Detail komik, daftar chapter, listing |
| `COLD` | 24 jam | 100 | Data chapter statis |

- Item dengan ukuran estimasi `> ~500 KB` otomatis di-skip agar RAM tetap aman.
- Invalidasi otomatis dipanggil saat scraper selesai sukses (`cacheService.invalidateComic`, `invalidateChapter`, `invalidateHomepage`, `clearByPattern`, dan `statsService.invalidateCache`).
- Cache dapat dinonaktifkan untuk debugging melalui `CACHE_ENABLED=false`.

---

## 4. Structured Logging & Audit (Pino)

Dikonfigurasi di `config/logger.js` dan diakses dari kode server melalui adapter `utils/smartLogger.js`:

- **Format & Rotasi**: NDJSON terstruktur dengan rotasi harian/ukuran via `pino-roll` untuk file `app`, `error`, dan `audit` (di dev otomatis memakai `pino-pretty`).
- **Korelasi Request (`AsyncLocalStorage`)**: `utils/requestContext.js` + `middlewares/requestLogger.middleware.js` melampirkan `reqId` (`X-Request-Id`), `userId`, dan `username` ke setiap log selama lifecycle request.
- **Keamanan & Redaction**: Password, cookie, authorization header, token, dan parameter raw SQL otomatis di-redact; query lambat dicatat sesuai `SLOW_QUERY_MS`.
- **Audit Events**: Aktivitas sensitif (login/gagal, perubahan password, manajemen user, kontrol scraper, perubahan jadwal/proxy, rate limit, download log) dicatat via `logger.audit(event, meta)`.
- **Admin Log Viewer**: Halaman `/admin/logs` dan `GET /admin/logs/download` mendukung filter `source` (`app`, `error`, `audit`, `scraper`), level, kategori, `reqId`, dan perlindungan path traversal dengan batas pembacaan tail 2 MB.

---

## 5. Keamanan & Middleware

- **Autentikasi**: Session cookie `af.sid` disimpan di MongoDB (`httpOnly: true`, `sameSite: 'lax'`, `secure: true` di production HTTPS). Password di-hash dengan `bcrypt` (12 salt rounds).
- **Proxy Awareness**: Saat `NODE_ENV=production`, `app.set('trust proxy', 1)` aktif agar cookie secure dan IP client di belakang **Caddy** bekerja benar.
- **Proteksi Route**: Middleware kanonik di `middlewares/index.js` memisahkan varian **Web** (`isAuthenticated`, `isAdmin`, `hasRole`) dan **API** (`isAuthenticatedAPI`, `isAdminAPI`, `hasRoleAPI`).
- **Keamanan HTTP & Performa**: `securityHeaders` (`X-Frame-Options: SAMEORIGIN`, HSTS kondisional), `compressionMiddleware` (gzip response `>= 1 KB`), serta rate limiter untuk auth & API umum.

---

## 6. Integrasi Scraper Mandiri

- Seluruh kode scraper berada di `scraper/` (dengan `package.json` & koneksi MySQL terpisah) dan **tidak pernah di-import** ke runtime Express.
- **`services/scraperRunnerService.js`**: mengelola **single-job mutex** global (mencegah bentrok antara run manual & periodic), sequential multi-source spawn (`komiku` → `shinigami`), watchdog timeout (`SIGTERM` → `SIGKILL`), ring-buffer output console, invalidasi cache otomatis, mapping exit code `2` → `paused_proxy_exhausted`, dan pembersihan file sementara `scraper/.runtime-proxies.json`.
- **`services/scraperSchedulerService.js`**: scheduler periodic berbasis `croner` (default **nonaktif**, jadwal default `daily` pukul `07:00 WIB`, sumber default `shinigami`, batas minimal `15` menit untuk `every_minutes` & custom `cron`).
- **`services/scraperProxyService.js`**: mengelola pool proxy **Webshare Free** di MongoDB (default **OFF**), masking kredensial & token Download URL, sync otomatis HTTPS khusus domain `webshare.io`, dan health-check sebelum dipakai.

Lihat detail operasional CLI dan anti-skip di [scraper/README.md](../scraper/README.md).
