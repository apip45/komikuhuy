# Referensi Environment Variables — AF-Komik V2

Salin [.env.example](../.env.example) menjadi `.env` lalu sesuaikan nilainya. **Jangan pernah** meng-commit file `.env` ke Git.

---

## 1. Server

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `NODE_ENV` | `development` | `development` atau `production` |
| `PORT` | `3000` | Port HTTP internal server Express |

## 2. MongoDB Atlas

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `MONGODB_URI` | *(wajib)* | Connection string `mongodb+srv://...` dari MongoDB Atlas |
| `MONGODB_DBNAME` | `af_komik_v2` | Nama database MongoDB untuk user, session & config scraper |

## 3. MariaDB / MySQL

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `MYSQL_HOST` | `localhost` | Host MariaDB/MySQL (`127.0.0.1` pada VPS lokal) |
| `MYSQL_PORT` | `3306` | Port MariaDB/MySQL |
| `MYSQL_USER` | *(wajib)* | User aplikasi MariaDB |
| `MYSQL_PASSWORD` | `''` | Password user MariaDB |
| `MYSQL_DATABASE` | *(wajib)* | Nama database konten komik (mis. `af_komik`) |

## 4. Session & Cookie

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `SESSION_SECRET` | *(wajib)* | String acak kuat untuk sign cookie `af.sid` (`openssl rand -hex 64`) |
| `SESSION_MAX_AGE` | `86400000` | Durasi session dalam ms (`86400000` = 24 jam) |
| `COOKIE_SECURE` | `false` | Set `true` saat memakai HTTPS (mis. Caddy di production) |

## 5. Cache

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `CACHE_ENABLED` | `true` | Set `false` untuk mematikan 3-tier in-memory cache saat debugging |

## 6. Scraper Sumber (Komiku & Shinigami)

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `KOMIKU_BASE_URL` | `https://komiku.to` | Domain utama Komiku v2 (API-first + fallback SSR HTML, mudah diganti bila domain berubah) |
| `SHINIGAMI_BASE_URL` | `https://s2.shinigami.mx` | Domain web Shinigami (mudah diganti bila domain berubah) |
| `SHINIGAMI_API_URL` | `https://api.shinigami.io/v1` | Endpoint API internal Shinigami |
| `SHINIGAMI_IMAGE_BASE_URL` | `https://delivery.shngm.id` | Base URL CDN gambar chapter Shinigami |
| `CF_CLEARANCE` | *(kosong)* | Cookie opsional untuk melewati challenge Cloudflare |
| `SCRAPER_USER_AGENT` | `Mozilla/5.0 (Linux; Android 16; Pixel 10) ... Chrome/159.0.0.0 Mobile Safari/537.36` | User-Agent global untuk semua scraper (Komiku, Shinigami, Full Multi-Branch, dan Proxy Test); jika diisi, selalu diprioritaskan di atas rotasi UA bawaan |

## 7. Logging (Pino)

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `LOG_LEVEL` | `debug` (dev) / `info` (prod) | `trace`, `debug`, `info`, `warn`, `error`, atau `fatal` |
| `LOG_DIR` | `logs` | Direktori file log NDJSON |
| `LOG_MAX_SIZE` | `10m` | Ukuran maksimal per file sebelum rotasi |
| `LOG_RETENTION_DAYS` | `14` | Retensi file log `app` & `audit` |
| `LOG_ERROR_RETENTION_DAYS` | `30` | Retensi file log `error` |
| `SLOW_QUERY_MS` | `300` | Ambang waktu (ms) untuk warning slow query MySQL |

## 8. Periodic Auto-Scraper Scheduler

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `SCRAPER_SCHEDULER_ENABLED` | `true` | Kill-switch global scheduler (jadwal tetap **nonaktif** sampai diaktifkan di `/admin/scraper`) |
| `SCRAPER_DEFAULT_TIMEZONE` | `Asia/Jakarta` | Timezone default jadwal (`croner`) |
| `SCRAPER_DEFAULT_TIME` | `07:00` | Jam default mode `daily` |
| `SCRAPER_DEFAULT_TIMEOUT_MINUTES` | `45` | Batas watchdog timeout per eksekusi periodic |

## 9. Multi-Branch Full Scraper

| Variabel | Default | Keterangan |
|----------|---------|------------|
| `SCRAPER_MAX_BRANCHES` | `5` | Acuan batas maksimal cabang paralel (di-enforce di UI, API, dan CLI) |
| `SCRAPER_DEFAULT_BRANCHES` | `2` | Jumlah cabang default saat Full Scraper dimulai |
| `SCRAPER_DB_POOL_LIMIT` | `8` | Batas koneksi pool MySQL scraper (di-clamp `1..10`) |

---

## Catatan Keamanan
- Set permission file `.env` menjadi `chmod 600 .env` di server Linux.
- Generate `SESSION_SECRET` baru khusus production:
  ```bash
  node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
  ```
