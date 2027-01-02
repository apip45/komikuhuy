# Referensi Routes & REST API — AF-Komik V2

Semua endpoint API mengembalikan JSON dengan format standar dari `utils/apiResponse.js`:

```json
{
  "status": "success | error",
  "message": "Pesan ringkas",
  "data": null
}
```

Autentikasi API menggunakan **session cookie `af.sid`** yang disimpan di MongoDB Atlas.

---

## 1. Web Routes (EJS)

| Method | Path | Akses | Keterangan |
|--------|------|-------|------------|
| `GET` | `/` | Publik | Homepage + continue reading (bila login) |
| `GET` | `/comics` | Publik | Daftar & filter komik (search, genre, type, status, sort, pagination) |
| `GET` | `/comics/:param` | Publik | Detail komik & daftar chapter |
| `GET` | `/comics/:param/:chapterParam` | Publik | Reader chapter (long-scroll, switcher, zoom, progress) |
| `GET` / `POST` | `/login`, `/register` | Guest | Login & registrasi akun |
| `POST` | `/logout` | Login | Akhiri session |
| `GET` | `/profile` | Login | Halaman profil & ubah password |
| `GET` | `/bookmarks` | Login | Daftar bookmark pengguna |
| `GET` | `/history` | Login / Guest | Riwayat baca (guest menggunakan `localStorage`) |
| `GET` | `/admin` | Admin | Dashboard ringkasan sistem |
| `GET` | `/admin/users` | Admin | Manajemen pengguna |
| `GET` | `/admin/comics` | Admin | Manajemen komik, pencarian & tab Bulk Provider Recovery |
| `GET` | `/admin/comics/:param` | Admin | Edit manual komik, tautan `komik_source`, override 1 judul & daftar chapter |
| `GET` | `/admin/scraper` | Admin | Kontrol scraper, periodic scheduler & proxy Webshare Free |
| `GET` | `/admin/logs` | Admin | Viewer log terstruktur (`app`, `error`, `audit`, `scraper`) |
| `GET` | `/admin/logs/download?source=<src>` | Admin | Unduh file log aktif (allowlist + audit) |
| `GET` | `/admin/cache` | Admin | Monitor & kontrol 3-tier cache |

---

## 2. Auth API (`/api/auth`)

| Method | Endpoint | Akses | Keterangan |
|--------|----------|-------|------------|
| `POST` | `/api/auth/register` | Publik (rate-limited) | Registrasi user baru (`username`, `email`, `password`) |
| `POST` | `/api/auth/login` | Publik (rate-limited) | Login (`email`/username, `password`), menerbitkan cookie `af.sid` |
| `POST` | `/api/auth/logout` | Login | Hapus session |
| `GET` | `/api/auth/me` | Login | Info user saat ini |
| `PUT` | `/api/auth/profile` | Login | Perbarui `username`, `email`, atau `displayName` |
| `PUT` | `/api/auth/password` | Login | Ubah password |
| `GET` | `/api/auth/stats` | Login | Statistik baca user |

---

## 3. Comics & Reader API (`/api/comics`)

| Method | Endpoint | Akses | Keterangan |
|--------|----------|-------|------------|
| `GET` | `/api/comics` | Publik | Daftar komik berpaginasi (`page`, `limit`) |
| `GET` | `/api/comics/search` | Publik | Pencarian & filter (`q`, `genre`, `page`, `limit`) |
| `GET` | `/api/comics/genres` | Publik | Daftar seluruh genre unik |
| `GET` | `/api/comics/:param` | Publik | Detail komik berdasarkan slug |
| `GET` | `/api/comics/:param/chapters` | Publik | Daftar chapter komik |
| `GET` | `/api/comics/:param/chapters/:chapterParam` | Publik | Konten gambar chapter + navigasi `prev`/`next` |

---

## 4. User Bookmarks, History & Resume API (`/api`)

| Method | Endpoint | Akses | Keterangan |
|--------|----------|-------|------------|
| `GET` | `/api/bookmarks` | Login | Daftar bookmark (`page`, `limit`) |
| `POST` | `/api/bookmarks/:comicParam` | Login | Tambah bookmark |
| `DELETE` | `/api/bookmarks/:comicParam` | Login | Hapus bookmark |
| `GET` | `/api/bookmarks/:comicParam/status` | Login | Cek status bookmark |
| `POST` | `/api/bookmarks/:comicParam/toggle` | Login | Toggle bookmark |
| `GET` | `/api/history` | Login | Daftar riwayat baca (`page`, `limit`) |
| `DELETE` | `/api/history` | Login | Hapus semua riwayat baca |
| `DELETE` | `/api/history/:comicParam` | Login | Hapus satu entri riwayat |
| `GET` | `/api/resume/:comicParam` | Login | Ambil chapter terakhir untuk lanjut membaca |

---

## 5. Read Chapters API (`/api/read-chapters`)

| Method | Endpoint | Akses | Keterangan |
|--------|----------|-------|------------|
| `POST` | `/api/read-chapters/mark` | Login | Tandai chapter sudah dibaca (`chapterId`, `comicId`) |
| `DELETE` | `/api/read-chapters/unmark` | Login | Hapus tanda baca (`chapterId`) |
| `GET` | `/api/read-chapters/status/:chapterId` | Opsional | Status baca chapter |
| `GET` | `/api/read-chapters/comic/:comicId` | Opsional | Daftar ID chapter yang sudah dibaca pada komik |
| `GET` | `/api/read-chapters/stats` | Login | Statistik total chapter & komik yang dibaca |

---

## 6. Health & Cache API (`/api/health`)

| Method | Endpoint | Akses | Keterangan |
|--------|----------|-------|------------|
| `GET` | `/api/health` | Publik | Health check aplikasi, cache, dan memori (`200` / `503`) |
| `GET` | `/api/health/cache` | Publik | Statistik 3-tier cache |
| `POST` | `/api/health/cache/clear` | Admin | Bersihkan cache (seluruh atau berdasarkan `pattern`) |

---

## 7. Admin API (`/api/admin`)

Seluruh endpoint di bawah memerlukan `isAuthenticatedAPI` + `isAdminAPI`.

| Method | Endpoint | Keterangan |
|--------|----------|------------|
| `GET` | `/api/admin/stats` | Statistik sistem & database |
| `GET` | `/api/admin/users` | Daftar user berpaginasi |
| `POST` | `/api/admin/users/:id/role` | Ubah role user (`user` / `admin`) |
| `POST` | `/api/admin/users/:id/reset-password` | Reset password ke password sementara |
| `POST` | `/api/admin/users/:id/toggle-status` | Aktifkan / nonaktifkan akun user |
| `GET` | `/api/admin/comics` | Daftar komik admin berpaginasi (`q`, `source`, `status`, `type`, `sort`, `page`, `limit`) + `sources` & `sourceBreakdown` |
| `GET` | `/api/admin/comics/bulk-override/status` | Status job aktif, breakdown provider, dan checkpoint bulk override (`unmatchedComics`, `failedComics`) |
| `POST` | `/api/admin/comics/bulk-override` | Jalankan job pemulihan provider massal (`from`, `to`, `mode`, `limit`, `resume`, `reset`, `retryFailed`, `retryUnmatched`, `proxyMode`) |
| `GET` | `/api/admin/comics/:param` | Detail komik, daftar `komik_source`, dan chapter berpaginasi (`chapterPage`, `chapterLimit`, `chapterSource`) |
| `PUT` | `/api/admin/comics/:param` | Edit manual field allowlisted (`title`, `thumbnail`, `description`, `synopsis`, `genres`, `status`, `author`, `comic_type`, `latest_chapter`) |
| `POST` | `/api/admin/comics/:param/sources` | Tautkan mapping provider secondary di `komik_source` (`source`, `sourceId`, `sourceUrl`) |
| `DELETE` | `/api/admin/comics/:param/sources/:source` | Hapus tautan provider secondary (menolak hapus primary) |
| `POST` | `/api/admin/comics/:param/override/preview` | Preview diff & rencana chapter (dry-run, tanpa mengunci job scraper aktif) |
| `POST` | `/api/admin/comics/:param/override` | Jalankan job override 1 judul di latar belakang (`selective` / `full-replace`) |
| `GET` | `/api/admin/scraper/status` | Status job scraper aktif, state terakhir, progress & jadwal |
| `POST` | `/api/admin/scraper/full` | Jalankan Full Scraper (`source`, `branches`, `startPage`, `endPage`, `resume`, `reset`, `retryFailed`, `proxyMode`) |
| `POST` | `/api/admin/scraper/latest` | Jalankan Latest Scraper |
| `POST` | `/api/admin/scraper/single` | Jalankan Single Comic Scraper (`comicParam`, `source`) |
| `POST` | `/api/admin/scraper/stop` | Hentikan scraper yang sedang berjalan |
| `POST` | `/api/admin/scraper/:type/stop` | Hentikan scraper berdasarkan tipe |
| `GET` | `/api/admin/scraper/output` | Output live scraper aktif / terakhir |
| `GET` | `/api/admin/scraper/:type/output` | Output live per tipe scraper |
| `GET` | `/api/admin/scraper/schedule` | Ambil konfigurasi & 20 riwayat periodic auto-scraper |
| `PUT` | `/api/admin/scraper/schedule` | Simpan jadwal (`daily` / `every_hours` / `every_minutes` / `cron`, min `15` menit) |
| `POST` | `/api/admin/scraper/schedule/toggle` | Aktifkan / jeda jadwal periodic |
| `POST` | `/api/admin/scraper/schedule/run-now` | Jalankan periodic scraper segera |
| `GET` | `/api/admin/scraper/proxies` | Ambil konfigurasi proxy Webshare Free (kredensial ter-mask) |
| `PUT` | `/api/admin/scraper/proxies` | Simpan mode & daftar proxy (hapus mati / hapus per ID / bulk paste) |
| `POST` | `/api/admin/scraper/proxies/sync-webshare` | Sync daftar proxy dari Webshare Download URL |
| `POST` | `/api/admin/scraper/proxies/test` | Uji konektivitas & latency seluruh proxy |
| `GET` | `/api/admin/logs` | Ambil & filter log (`source`, `level`, `category`, `reqId`, `search`, `limit`) |
