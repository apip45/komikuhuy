# Panduan Setup & Deployment — AF-Komik V2

Panduan lengkap instalasi **AF-Komik V2** untuk **server Ubuntu (otomatis & manual)** maupun **development lokal**.

> **Catatan Database:** Aplikasi ini menggunakan **MariaDB/MySQL** lokal untuk konten komik dan **MongoDB Atlas (eksternal)** untuk data user/session/operasional. **Tidak perlu** menginstall MongoDB di server.

---

## Prasyarat

- **Server Production**: Ubuntu 20.04 / 22.04 / 24.04 LTS (akses `sudo`/`root`), disarankan minimal 1 GB RAM + 2 GB swap.
- **Akun MongoDB Atlas**: Cluster aktif, database user dengan password, dan akses **Network Access** untuk menambahkan IP publik VPS.
- **Domain** *(opsional)*: A record diarahkan ke IP VPS apabila ingin HTTPS otomatis melalui **Caddy**.

---

## Bagian A — Setup Server Ubuntu Otomatis (Script)

Repository menyediakan script idempoten [setup-server.sh](../scripts/setup-server.sh) yang otomatis memeriksa komponen yang sudah terinstall dan **melewatinya (skip)** bila sudah tersedia:

- Paket dasar & build tools (`apt`) + timezone `Asia/Jakarta` (WIB)
- Swapfile 2 GB otomatis bila RAM `< 2 GB` dan belum ada swap
- **Node.js 20 LTS** *(skip jika Node `>= 18` sudah terinstall)*
- **MariaDB Server** + tuning low-RAM (`utf8mb4_unicode_ci`, `bind-address = 127.0.0.1`) *(skip jika MariaDB/MySQL sudah terinstall)*
- **PM2** global *(skip jika sudah terinstall)*
- **Caddy** reverse proxy + HTTPS otomatis *(skip jika sudah terinstall)*
- Instalasi dependencies **root** dan **`scraper/`**
- Pembuatan `.env` aman (`chmod 600`) dengan `SESSION_SECRET` & password MariaDB acak *(skip jika `.env` sudah ada)*
- Migrasi database (`npm run migrate` & `npm run migrate:mongo` bila URI Atlas siap)
- Menjalankan aplikasi via [ecosystem.config.js](../ecosystem.config.js) (PM2 single-instance)
- Aturan firewall UFW (jika UFW aktif) dan pengecekan `/api/health`

### Cara Menjalankan

```bash
chmod +x scripts/setup-server.sh

# 1. Mode interaktif (disarankan untuk pemula)
sudo ./scripts/setup-server.sh

# 2. Mode cepat dengan domain Caddy (otomatis HTTPS & COOKIE_SECURE=true)
sudo ./scripts/setup-server.sh --domain komik.domainanda.com

# 3. Mode non-interaktif (automasi)
sudo ./scripts/setup-server.sh --non-interactive \
  --domain komik.domainanda.com \
  --mongodb-uri "mongodb+srv://USER:PASS@CLUSTER.mongodb.net/?retryWrites=true&w=majority" \
  --mongodb-dbname af_komik_v2
```

### Daftar Flag Opsional

| Flag | Deskripsi |
|------|-----------|
| `--non-interactive` | Jalankan tanpa prompt interaktif (gunakan flag/env/default) |
| `--domain <domain>` | Tulis site config Caddy & aktifkan `COOKIE_SECURE=true` pada `.env` baru |
| `--port <port>` | Port internal Express (default: `3000`) |
| `--db-name <name>` | Nama database MariaDB (default: `af_komik`) |
| `--db-user <user>` | User aplikasi MariaDB (default: `afkomik`) |
| `--db-pass <pass>` | Password MariaDB (default: auto-generate acak kuat) |
| `--mongodb-uri <uri>` | Connection string MongoDB Atlas |
| `--mongodb-dbname <name>` | Nama database MongoDB Atlas (default: `af_komik_v2`) |
| `--skip-swap` | Lewati pembuatan swapfile |
| `--skip-caddy` | Lewati instalasi & konfigurasi Caddy |
| `--skip-caddy-config` | Install Caddy (bila belum ada) tanpa menulis Caddyfile |
| `--skip-pm2` | Lewati instalasi PM2 & auto-start aplikasi |
| `--skip-migrate` | Lewati `npm run migrate` & `npm run migrate:mongo` |
| `--skip-ufw` | Lewati pembaruan aturan firewall UFW |

### Verifikasi Pasca-Setup
1. Pastikan IP publik VPS (ditampilkan di ringkasan script) sudah ditambahkan ke **MongoDB Atlas → Network Access**.
2. Bila sebelumnya `MONGODB_URI` belum diisi: edit `.env`, jalankan `npm run migrate:mongo`, lalu `pm2 start ecosystem.config.js --env production && pm2 save`.
3. Cek status aplikasi & health endpoint:
   ```bash
   pm2 status
   curl http://127.0.0.1:3000/api/health
   ```

---

## Bagian B — Setup Server Ubuntu Manual (Referensi Step-by-Step)

Gunakan langkah berikut jika script otomatis mengalami kendala atau Anda ingin mengonfigurasi setiap komponen secara manual.

### 1. Paket Dasar & Timezone

```bash
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
  curl git ca-certificates gnupg openssl unzip \
  build-essential python3 lsb-release \
  debian-keyring debian-archive-keyring apt-transport-https

sudo timedatectl set-timezone Asia/Jakarta
```

### 2. Swapfile 2 GB (Direkomendasikan untuk VPS RAM 1 GB)

Cek dulu dengan `swapon --show`. Jika belum ada swap:

```bash
sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-af-komik-swap.conf
sudo sysctl -p /etc/sysctl.d/99-af-komik-swap.conf
```

### 3. Install Node.js 20 LTS

Cek dulu `node -v`. Lewati jika sudah `>= v18.0.0`.

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v && npm -v
```

### 4. Install & Konfigurasi MariaDB Server

Cek dulu `mariadbd --version` atau `mysqld --version`. Lewati instalasi bila sudah ada.

```bash
sudo apt-get install -y mariadb-server mariadb-client
sudo systemctl enable --now mariadb
```

Tambahkan konfigurasi tuning hemat RAM (untuk VPS `< 2 GB`):

```bash
sudo tee /etc/mysql/mariadb.conf.d/99-af-komik-lowram.cnf >/dev/null <<'EOF'
[mysqld]
bind-address = 127.0.0.1
character-set-server = utf8mb4
collation-server = utf8mb4_unicode_ci
innodb_buffer_pool_size = 128M
innodb_log_file_size = 32M
max_connections = 35
performance_schema = OFF
EOF
sudo systemctl restart mariadb
```

Buat database `af_komik` dan user aplikasi (ganti `GANTI_PASSWORD_KUAT`):

```bash
sudo mariadb -u root <<'EOF'
DELETE FROM mysql.user WHERE User='';
DELETE FROM mysql.user WHERE User='root' AND Host NOT IN ('localhost', '127.0.0.1', '::1');
DROP DATABASE IF EXISTS test;
DELETE FROM mysql.db WHERE Db='test' OR Db='test\_%';
CREATE DATABASE IF NOT EXISTS `af_komik` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'afkomik'@'localhost' IDENTIFIED BY 'GANTI_PASSWORD_KUAT';
CREATE USER IF NOT EXISTS 'afkomik'@'127.0.0.1' IDENTIFIED BY 'GANTI_PASSWORD_KUAT';
GRANT ALL PRIVILEGES ON `af_komik`.* TO 'afkomik'@'localhost';
GRANT ALL PRIVILEGES ON `af_komik`.* TO 'afkomik'@'127.0.0.1';
FLUSH PRIVILEGES;
EOF
```

### 5. Setup MongoDB Atlas (Eksternal)

1. Login ke [MongoDB Atlas](https://cloud.mongodb.com/), buat cluster, dan buat Database User (read/write).
2. Cek IP publik VPS:
   ```bash
   curl -s https://api.ipify.org; echo
   ```
3. Tambahkan IP tersebut di **Network Access → Add IP Address**.
4. Salin connection string (`mongodb+srv://...`) untuk nilai `MONGODB_URI` di `.env`.

### 6. Clone Repository & Install Dependencies

**Penting:** aplikasi utama dan `scraper/` memiliki `package.json` terpisah, jadi keduanya wajib di-install.

```bash
git clone <URL_REPOSITORY_ANDA> komikuhuy
cd komikuhuy

mkdir -p logs scraper/logs
npm ci --omit=dev
npm --prefix scraper ci --omit=dev
```

### 7. Konfigurasi `.env`

```bash
cp .env.example .env
openssl rand -hex 64   # salin hasil ini untuk SESSION_SECRET
nano .env
chmod 600 .env
```

Nilai minimal yang wajib disesuaikan:

```env
NODE_ENV=production
PORT=3000
COOKIE_SECURE=true     # set 'false' jika masih akses lewat HTTP tanpa HTTPS

MONGODB_URI=mongodb+srv://USER:PASS@CLUSTER.mongodb.net/?retryWrites=true&w=majority
MONGODB_DBNAME=af_komik_v2

MYSQL_HOST=127.0.0.1
MYSQL_PORT=3306
MYSQL_USER=afkomik
MYSQL_PASSWORD=GANTI_PASSWORD_KUAT
MYSQL_DATABASE=af_komik

SESSION_SECRET=<hasil_openssl_rand_hex_64>
LOG_LEVEL=info
```

Lihat daftar lengkap variabel di [ENVIRONMENT.md](./ENVIRONMENT.md).

### 8. Jalankan Migrasi Database

```bash
npm run migrate            # Migrasi tabel & index MariaDB/MySQL (001–004)
npm run migrate:mongo      # Sinkronisasi index Mongoose ke MongoDB Atlas
npm run migrate:status     # Pastikan semua migrasi berstatus APPLIED
```

Detail CLI migrasi dapat dilihat di [database/README.md](../database/README.md).

### 9. Install & Jalankan dengan PM2

```bash
sudo npm install -g pm2
pm2 start ecosystem.config.js --env production
pm2 save
pm2 startup                # jalankan perintah sudo yang dicetak PM2 agar auto-start saat reboot
```

> Pastikan tetap menggunakan `instances: 1` (`exec_mode: 'fork'`) seperti di [ecosystem.config.js](../ecosystem.config.js) agar `node-cache`, scheduler `croner`, dan mutex scraper berjalan konsisten.

### 10. Install & Konfigurasi Caddy (Reverse Proxy + Auto HTTPS)

```bash
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
sudo apt-get update -y
sudo apt-get install -y caddy
sudo systemctl enable --now caddy
```

Buat konfigurasi situs (ganti `komik.domainanda.com`):

```bash
sudo mkdir -p /etc/caddy/conf.d /var/log/caddy
sudo chown caddy:caddy /var/log/caddy
sudo tee /etc/caddy/conf.d/af-komik.caddy >/dev/null <<'EOF'
komik.domainanda.com {
  encode zstd gzip
  reverse_proxy 127.0.0.1:3000 {
    header_up X-Real-IP {remote_host}
    header_up X-Forwarded-Proto {scheme}
  }
  log {
    output file /var/log/caddy/af-komik.access.log {
      roll_size 10mb
      roll_keep 5
    }
  }
}
EOF
```

Pastikan `/etc/caddy/Caddyfile` memuat baris `import /etc/caddy/conf.d/*.caddy`, lalu validasi dan reload:

```bash
grep -q '/etc/caddy/conf.d/\*.caddy' /etc/caddy/Caddyfile || \
  echo 'import /etc/caddy/conf.d/*.caddy' | sudo tee -a /etc/caddy/Caddyfile
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

### 11. Firewall (UFW) & Verifikasi

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
# JANGAN buka port 3306 (MariaDB) ke publik!
sudo ufw status

curl http://127.0.0.1:3000/api/health
```

---

## Bagian C — Setup Development Lokal (Windows / macOS / Linux)

1. Install **Node.js `>= 18`** dan **MySQL/MariaDB** lokal (atau gunakan server DB di jaringan lokal).
2. Install dependencies aplikasi & scraper:
   ```bash
   npm install
   npm --prefix scraper install
   ```
3. Salin `.env.example` ke `.env`, isi koneksi MySQL & MongoDB Atlas, dan pastikan:
   ```env
   NODE_ENV=development
   COOKIE_SECURE=false
   ```
4. Jalankan migrasi & server:
   ```bash
   npm run migrate:all
   npm run dev
   ```
5. Akses `http://localhost:3000` (atau port yang diatur di `.env`).

---

## Bagian D — Troubleshooting Umum

| Gejala | Penyebab & Solusi |
|--------|-------------------|
| `bad interpreter: /usr/bin/env bash^M` | File `.sh` ter-save sebagai CRLF di Windows. Jalankan `sed -i 's/\r$//' scripts/setup-server.sh`. |
| Gagal koneksi MongoDB Atlas (`ServerSelectionError`) | IP publik VPS belum di-whitelist di Atlas → *Network Access*, atau password di URI memiliki karakter khusus yang belum di-URL-encode. |
| Tidak bisa login `mariadb -u root` | Root MariaDB memakai password/auth plugin berbeda. Jalankan SQL pembuatan DB/user secara manual lewat user admin DB Anda. |
| Login berhasil tetapi session langsung hilang | `COOKIE_SECURE=true` dipakai pada koneksi HTTP non-HTTPS. Gunakan HTTPS via Caddy atau ubah sementara ke `COOKIE_SECURE=false`. |
| Error build native `bcrypt` saat `npm ci` | Pastikan `build-essential` dan `python3` sudah terinstall lalu jalankan ulang `npm ci --omit=dev`. |
| Cek log aplikasi & Caddy | `pm2 logs af-komik-v2`, `sudo journalctl -u caddy -n 50`, atau `/admin/logs` di web. |
