# AF-Komik V2 (`komikuhuy`)

Platform web baca komik online (manga, manhwa, manhua) berbasis **Node.js**, **Express**, dan **EJS** dengan arsitektur **dual database** (**MariaDB/MySQL** untuk konten komik dan **MongoDB Atlas** untuk data pengguna & operasional), dioptimalkan untuk berjalan ringan pada **VPS RAM 1 GB**.

---

## Fitur Utama

- **Katalog & Pencarian Komik**: Listing responsif dengan filter genre, tipe (`Manga`/`Manhwa`/`Manhua`), status (`Ongoing`/`Completed`), pencarian judul, dan pagination.
- **Comic Reader**: Tampilan long-scroll dengan navigasi prev/next chapter, chapter switcher, zoom & pengaturan lebar gambar, lazy loading, serta indikator progres baca.
- **Akun, Bookmark & Riwayat Baca**: Autentikasi session-based (`af.sid` di MongoDB Atlas, `bcrypt` 12 salt rounds), halaman profil, bookmark dengan penanda chapter baru, serta riwayat baca untuk pengguna login maupun tamu (`localStorage`).
- **Admin Dashboard**: Manajemen pengguna, monitor & kontrol 3-tier cache, viewer & unduh log terstruktur, serta kontrol scraper lengkap.
- **Scraper Mandiri Multi-Source**: CLI terpisah di `scraper/` untuk sumber **Komiku** dan **Shinigami**, lengkap dengan:
  - **Multi-Branch Full Scraper** berbasis *Dynamic Page Queue* (default `2` cabang, maks `5` via `.env`), 4-lapis anti-skip, dan checkpoint atomik.
  - **Proxy Pool Webshare Free** opsional (default `OFF`) dengan panduan setup di UI admin dan *Graceful Halt* (`exitCode = 2`) saat proxy habis/terblokir.
  - **Periodic Auto-Scraper** berbasis `croner` (default nonaktif, jadwal default harian `07:00 WIB`, sumber default `shinigami`).
- **Observability & Performa**: 3-tier in-memory cache (`node-cache`), compression gzip, security headers, rate limiter, serta structured logging & audit via **Pino** (`pino-http` + `pino-roll`).

---

## Tech Stack

| Komponen | Teknologi |
|----------|-----------|
| Runtime & Web | Node.js `>= 18` (CommonJS), Express `4`, EJS + `express-ejs-layouts` |
| Database Konten | MariaDB / MySQL (`mysql2/promise`) |
| Database User & Operasional | MongoDB Atlas (`mongoose`, `connect-mongo`) |
| Cache & Logging | `node-cache` (3-tier HOT/WARM/COLD), Pino + `pino-http` + `pino-roll` |
| Scheduler & Scraper | `croner`, `axios`, `cheerio`, `http/https/socks-proxy-agent` |
| Deployment | Ubuntu, PM2 (1 instance fork), Caddy (reverse proxy & auto HTTPS) |

---

## Struktur Singkat Proyek

```text
app.js                 # Entry point server Express
ecosystem.config.js    # Konfigurasi PM2 (1 instance, tuned untuk VPS 1 GB)
config/                # Koneksi MongoDB, MySQL, session, cache, logger Pino
controllers/           # Web, API, dan Admin controllers
routes/                # Web routes & REST API routes (/api/*)
middlewares/           # Auth/role, request context, HTTP logger, security, rate limit
models/                # Model MySQL (komik/chapter/image) & MongoDB (user/dll.)
services/              # Cache, stats, scraper runner, scheduler, dan proxy service
utils/                 # API response helper, requestContext, smartLogger
views/                 # Template EJS (layouts, pages, partials, errors)
public/                # Aset statis (CSS, JS, gambar)
database/              # CLI migrasi MySQL & sync index MongoDB
scraper/               # Program CLI scraper mandiri (terpisah dari runtime Express)
scripts/               # Script setup awal server Ubuntu (setup-server.sh)
docs/                  # Dokumentasi teknis terpisah
```

---

## Quick Start

### Development Lokal

```bash
# 1. Install dependencies (aplikasi utama & scraper)
npm install
npm --prefix scraper install

# 2. Konfigurasi environment
cp .env.example .env
# Edit .env (MYSQL_*, MONGODB_URI Atlas, SESSION_SECRET, COOKIE_SECURE=false)

# 3. Jalankan migrasi & sync index
npm run migrate:all

# 4. Jalankan server dev
npm run dev
```

Akses di `http://localhost:3000`.

### Setup Server Ubuntu (Otomatis)

```bash
chmod +x scripts/setup-server.sh
sudo ./scripts/setup-server.sh --domain komik.domainanda.com
```

Script otomatis melewati (*skip*) komponen yang sudah terinstall (Node.js `>= 18`, MariaDB, PM2, Caddy, swap, dan `.env`) serta **tidak** menginstall MongoDB lokal karena menggunakan MongoDB Atlas. Panduan lengkap beserta langkah **setup manual** tersedia di [docs/SETUP.md](docs/SETUP.md).

---

## Dokumentasi Proyek

| Dokumen | Deskripsi |
|---------|-----------|
| [Panduan Setup & Deployment](docs/SETUP.md) | Setup server Ubuntu otomatis (script) & manual step-by-step, dev lokal, dan troubleshooting |
| [Arsitektur Sistem](docs/ARCHITECTURE.md) | Dual database, caching 3-tier, structured logging Pino, keamanan, dan integrasi scraper |
| [Referensi Routes & REST API](docs/API.md) | Daftar halaman web dan endpoint API (`/api/*`) |
| [Environment Variables](docs/ENVIRONMENT.md) | Penjelasan seluruh variabel `.env` |
| [Database Migrations](database/README.md) | Panduan CLI migrasi MySQL & sync index MongoDB |
| [Scraper CLI & Proxy Webshare Free](scraper/README.md) | Mode Full/Latest/Single/Fix, multi-cabang `queue`, 4-lapis anti-skip, dan proxy Webshare |

---

## Kontak & Lisensi

- **GitHub**: [github.com/apip45](https://github.com/apip45)
- **Lisensi**: MIT License