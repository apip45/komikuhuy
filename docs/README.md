# Dokumentasi — AF-Komik V2

Indeks dokumentasi utama proyek **AF-Komik V2 (`komikuhuy`)**.

## Dokumentasi Inti

| Dokumen | Isi |
|---------|-----|
| [SETUP.md](./SETUP.md) | Setup server Ubuntu otomatis (`scripts/setup-server.sh`) & manual step-by-step (Node.js, MariaDB, MongoDB Atlas, PM2, Caddy), dev lokal, dan troubleshooting |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Arsitektur dual database, 3-tier in-memory cache, Pino structured logging & audit, keamanan, dan integrasi scraper |
| [API.md](./API.md) | Referensi web routes & seluruh REST API (`/api/*`) |
| [ENVIRONMENT.md](./ENVIRONMENT.md) | Referensi lengkap variabel `.env` |
| [Database Migrations](../database/README.md) | CLI migrasi MySQL & sinkronisasi index MongoDB Atlas |
| [Scraper CLI & Proxy](../scraper/README.md) | Scraper multi-source (Komiku/Shinigami), multi-cabang `queue`, 4-lapis anti-skip, dan Webshare Free |

> **Catatan:** File dokumentasi lain di folder `docs/` merupakan catatan historis, laporan audit, atau rancangan bertahap selama pengembangan. Untuk referensi perilaku sistem terkini, gunakan dokumentasi inti di atas.
