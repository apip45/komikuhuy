#!/usr/bin/env bash
# ===========================================
# AF-Komik V2 - Ubuntu Initial Server Setup
# ===========================================
# Stack:
#   - Ubuntu (apt + systemd)
#   - Node.js 20 LTS (skipped if Node >= 18 is already installed)
#   - MariaDB Server (skipped if MariaDB/MySQL server is already installed)
#   - External MongoDB Atlas (local MongoDB is NOT installed)
#   - PM2 Process Manager (skipped if already installed)
#   - Caddy Reverse Proxy + Auto HTTPS (skipped if already installed)
#   - Swapfile 2G for < 2GB RAM VPS (skipped if swap already exists)
#
# Usage:
#   chmod +x scripts/setup-server.sh
#   sudo ./scripts/setup-server.sh [options]

set -euo pipefail

# ===========================================
# Logging Helpers
# ===========================================
COLOR_RESET='\033[0m'
COLOR_CYAN='\033[0;36m'
COLOR_GREEN='\033[0;32m'
COLOR_YELLOW='\033[1;33m'
COLOR_RED='\033[0;31m'
COLOR_BLUE='\033[0;34m'

log_info() { printf "${COLOR_CYAN}[INFO]${COLOR_RESET} %s\n" "$*"; }
log_ok()   { printf "${COLOR_GREEN}[ OK ]${COLOR_RESET} %s\n" "$*"; }
log_skip() { printf "${COLOR_BLUE}[SKIP]${COLOR_RESET} %s\n" "$*"; }
log_warn() { printf "${COLOR_YELLOW}[WARN]${COLOR_RESET} %s\n" "$*"; }
log_err()  { printf "${COLOR_RED}[ERR ]${COLOR_RESET} %s\n" "$*" >&2; }
log_step() { printf "\n${COLOR_CYAN}=== %s ===${COLOR_RESET}\n" "$*"; }

# ===========================================
# Defaults & CLI Options
# ===========================================
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
APP_USER="${SUDO_USER:-root}"
APP_HOME="$(eval echo "~${APP_USER}")"

NON_INTERACTIVE=false
SKIP_SWAP=false
SKIP_CADDY=false
SKIP_CADDY_CONFIG=false
SKIP_PM2=false
SKIP_MIGRATE=false
SKIP_UFW=false

APP_PORT="${PORT:-3000}"
CADDY_DOMAIN="${DOMAIN:-}"
DB_NAME="${MYSQL_DATABASE:-af_komik}"
DB_USER="${MYSQL_USER:-afkomik}"
DB_PASS="${MYSQL_PASSWORD:-}"
MONGODB_URI_INPUT="${MONGODB_URI:-}"
MONGODB_DBNAME_INPUT="${MONGODB_DBNAME:-af_komik_v2}"
SHINIGAMI_BASE_URL_INPUT="${SHINIGAMI_BASE_URL:-https://s2.shinigami.mx}"

APT_UPDATED=false
SUMMARY_INSTALLED=()
SUMMARY_SKIPPED=()
SUMMARY_WARNINGS=()

print_help() {
  cat <<'EOF'
AF-Komik V2 - Ubuntu Initial Server Setup Script

Usage:
  sudo ./scripts/setup-server.sh [options]

Options:
  --non-interactive       Jalankan tanpa prompt interaktif (pakai env/flag/default)
  --domain <domain>       Konfigurasi reverse proxy Caddy + HTTPS otomatis (sets COOKIE_SECURE=true)
  --port <port>           Port server Express (default: 3000)
  --db-name <name>        Nama database MariaDB (default: af_komik)
  --db-user <user>        Nama user aplikasi MariaDB (default: afkomik)
  --db-pass <pass>        Password user MariaDB (default: auto-generate acak kuat)
  --mongodb-uri <uri>     Connection string MongoDB Atlas
  --mongodb-dbname <name> Nama database MongoDB Atlas (default: af_komik_v2)
  --skip-swap             Lewati pembuatan swapfile
  --skip-caddy            Lewati instalasi & konfigurasi Caddy
  --skip-caddy-config     Install Caddy (jika belum ada) tanpa menulis Caddyfile
  --skip-pm2              Lewati instalasi PM2 & auto-start aplikasi
  --skip-migrate          Lewati npm run migrate & npm run migrate:mongo
  --skip-ufw              Lewati pengaturan firewall UFW
  -h, --help              Tampilkan bantuan ini
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    --domain) CADDY_DOMAIN="${2:-}"; shift 2 ;;
    --domain=*) CADDY_DOMAIN="${1#*=}"; shift ;;
    --port) APP_PORT="${2:-3000}"; shift 2 ;;
    --port=*) APP_PORT="${1#*=}"; shift ;;
    --db-name) DB_NAME="${2:-}"; shift 2 ;;
    --db-name=*) DB_NAME="${1#*=}"; shift ;;
    --db-user) DB_USER="${2:-}"; shift 2 ;;
    --db-user=*) DB_USER="${1#*=}"; shift ;;
    --db-pass) DB_PASS="${2:-}"; shift 2 ;;
    --db-pass=*) DB_PASS="${1#*=}"; shift ;;
    --mongodb-uri) MONGODB_URI_INPUT="${2:-}"; shift 2 ;;
    --mongodb-uri=*) MONGODB_URI_INPUT="${1#*=}"; shift ;;
    --mongodb-dbname) MONGODB_DBNAME_INPUT="${2:-}"; shift 2 ;;
    --mongodb-dbname=*) MONGODB_DBNAME_INPUT="${1#*=}"; shift ;;
    --skip-swap) SKIP_SWAP=true; shift ;;
    --skip-caddy) SKIP_CADDY=true; shift ;;
    --skip-caddy-config) SKIP_CADDY_CONFIG=true; shift ;;
    --skip-pm2) SKIP_PM2=true; shift ;;
    --skip-migrate) SKIP_MIGRATE=true; shift ;;
    --skip-ufw) SKIP_UFW=true; shift ;;
    -h|--help) print_help; exit 0 ;;
    *) log_err "Opsi tidak dikenal: $1 (gunakan --help)"; exit 1 ;;
  esac
done

# ===========================================
# Helper Functions
# ===========================================
apt_update_once() {
  if [[ "${APT_UPDATED}" == "false" ]]; then
    log_info "Menjalankan apt-get update..."
    apt-get update -y
    APT_UPDATED=true
  fi
}

run_as_app_user() {
  local cmd="$1"
  if [[ "${APP_USER}" == "root" ]]; then
    bash -lc "cd '${APP_DIR}' && ${cmd}"
  else
    sudo -u "${APP_USER}" -H bash -lc "cd '${APP_DIR}' && ${cmd}"
  fi
}

validate_identifier() {
  local val="$1"
  local label="$2"
  if [[ ! "${val}" =~ ^[a-zA-Z0-9_]+$ ]]; then
    log_err "${label} '${val}' tidak valid. Hanya huruf, angka, dan underscore (_) yang diperbolehkan."
    exit 1
  fi
}

generate_secret_hex() {
  openssl rand -hex 64
}

generate_safe_password() {
  openssl rand -base64 32 | tr -dc 'a-zA-Z0-9' | head -c 24
}

is_placeholder_mongo_uri() {
  local uri="$1"
  [[ -z "${uri}" || "${uri}" == *"your_username"* || "${uri}" == *"xxxxx"* ]]
}

read_env_value() {
  local key="$1"
  local file="${APP_DIR}/.env"
  if [[ ! -f "${file}" ]]; then
    echo ""
    return
  fi
  node -e '
    const fs = require("fs");
    const [file, key] = process.argv.slice(1);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(new RegExp("^" + key + "=(.*)$"));
      if (m) { process.stdout.write(m[1].trim()); break; }
    }
  ' "${file}" "${key}"
}

# ===========================================
# Preflight Checks
# ===========================================
if [[ "${EUID}" -ne 0 ]]; then
  log_err "Script ini harus dijalankan dengan sudo/root."
  log_info "Contoh: sudo ./scripts/setup-server.sh"
  exit 1
fi

if ! command -v apt-get >/dev/null 2>&1; then
  log_err "apt-get tidak ditemukan. Script ini ditujukan untuk Ubuntu/Debian."
  exit 1
fi

validate_identifier "${DB_NAME}" "Nama database"
validate_identifier "${DB_USER}" "Nama user MariaDB"

if [[ ! "${APP_PORT}" =~ ^[0-9]+$ ]] || (( APP_PORT < 1 || APP_PORT > 65535 )); then
  log_err "Port tidak valid: ${APP_PORT}"
  exit 1
fi

OS_PRETTY="Unknown Linux"
if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  OS_PRETTY="$(. /etc/os-release && echo "${PRETTY_NAME:-Ubuntu}")"
fi

TOTAL_RAM_MB="$(free -m | awk '/^Mem:/ {print $2}')"
PUBLIC_IP="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || echo 'TIDAK_TERDETEKSI')"

log_step "AF-Komik V2 Server Setup"
log_info "OS terdeteksi   : ${OS_PRETTY}"
log_info "Total RAM       : ${TOTAL_RAM_MB} MB"
log_info "Direktori app   : ${APP_DIR}"
log_info "User aplikasi   : ${APP_USER}"
log_info "IP publik VPS   : ${PUBLIC_IP}"
log_info "MongoDB         : Eksternal (MongoDB Atlas — instalasi lokal dilewati)"

# Interactive prompts (only when needed and allowed)
if [[ "${NON_INTERACTIVE}" == "false" && -t 0 ]]; then
  if [[ ! -f "${APP_DIR}/.env" ]]; then
    echo ""
    if [[ -z "${MONGODB_URI_INPUT}" ]]; then
      read -r -p "Masukkan MONGODB_URI Atlas (kosongkan untuk isi manual nanti): " MONGODB_URI_INPUT
    fi
    read -r -p "Nama database MongoDB [${MONGODB_DBNAME_INPUT}]: " input_mdb
    MONGODB_DBNAME_INPUT="${input_mdb:-${MONGODB_DBNAME_INPUT}}"

    read -r -p "Nama database MariaDB [${DB_NAME}]: " input_dbn
    DB_NAME="${input_dbn:-${DB_NAME}}"
    validate_identifier "${DB_NAME}" "Nama database"

    read -r -p "User aplikasi MariaDB [${DB_USER}]: " input_dbu
    DB_USER="${input_dbu:-${DB_USER}}"
    validate_identifier "${DB_USER}" "Nama user MariaDB"

    read -r -p "Link Shinigami base URL [${SHINIGAMI_BASE_URL_INPUT}]: " input_shini
    SHINIGAMI_BASE_URL_INPUT="${input_shini:-${SHINIGAMI_BASE_URL_INPUT}}"
  fi

  if [[ "${SKIP_CADDY}" == "false" && "${SKIP_CADDY_CONFIG}" == "false" && -z "${CADDY_DOMAIN}" ]]; then
    read -r -p "Domain untuk Caddy HTTPS (kosongkan jika konfigurasi Caddy nanti): " CADDY_DOMAIN
  fi
fi

# ===========================================
# Step 1: Base Packages & Timezone
# ===========================================
log_step "Step 1/10: Paket Dasar & Timezone"

BASE_PACKAGES=(
  curl
  git
  ca-certificates
  gnupg
  openssl
  unzip
  build-essential
  python3
  lsb-release
  debian-keyring
  debian-archive-keyring
  apt-transport-https
)

MISSING_PKGS=()
for pkg in "${BASE_PACKAGES[@]}"; do
  if ! dpkg -s "${pkg}" >/dev/null 2>&1; then
    MISSING_PKGS+=("${pkg}")
  fi
done

if [[ ${#MISSING_PKGS[@]} -eq 0 ]]; then
  log_skip "Semua paket dasar sudah terinstall"
  SUMMARY_SKIPPED+=("Base packages")
else
  apt_update_once
  log_info "Menginstall paket yang belum ada: ${MISSING_PKGS[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get install -y "${MISSING_PKGS[@]}"
  log_ok "Paket dasar selesai diinstall"
  SUMMARY_INSTALLED+=("Base packages (${#MISSING_PKGS[@]} paket)")
fi

CURRENT_TZ="$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone 2>/dev/null || true)"
if [[ "${CURRENT_TZ}" == "Asia/Jakarta" ]]; then
  log_skip "Timezone sudah Asia/Jakarta (WIB)"
  SUMMARY_SKIPPED+=("Timezone Asia/Jakarta")
elif command -v timedatectl >/dev/null 2>&1; then
  timedatectl set-timezone Asia/Jakarta
  log_ok "Timezone diatur ke Asia/Jakarta (WIB)"
  SUMMARY_INSTALLED+=("Timezone Asia/Jakarta")
fi

# ===========================================
# Step 2: Swap Memory (Low-RAM VPS)
# ===========================================
log_step "Step 2/10: Swap Memory"

if [[ "${SKIP_SWAP}" == "true" ]]; then
  log_skip "Swap dilewati (--skip-swap)"
  SUMMARY_SKIPPED+=("Swap (--skip-swap)")
elif [[ -n "$(swapon --show --noheadings 2>/dev/null || true)" ]]; then
  log_skip "Swap sudah aktif"
  SUMMARY_SKIPPED+=("Swap (sudah aktif)")
elif (( TOTAL_RAM_MB >= 2048 )); then
  log_skip "RAM server ${TOTAL_RAM_MB} MB >= 2048 MB, swap otomatis tidak diperlukan"
  SUMMARY_SKIPPED+=("Swap (RAM mencukupi)")
else
  log_info "Membuat swapfile 2G untuk melindungi VPS RAM ${TOTAL_RAM_MB} MB dari OOM..."
  if ! fallocate -l 2G /swapfile 2>/dev/null; then
    dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  fi
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  if ! grep -q '^/swapfile ' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-af-komik-swap.conf
  sysctl -q vm.swappiness=10 || true
  log_ok "Swapfile 2G berhasil diaktifkan"
  SUMMARY_INSTALLED+=("Swapfile 2G")
fi

# ===========================================
# Step 3: Node.js (>= 18)
# ===========================================
log_step "Step 3/10: Node.js (>= 18)"

NODE_INSTALLED=false
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)"
  NODE_VER="$(node -v 2>/dev/null || echo unknown)"
  if (( NODE_MAJOR >= 18 )); then
    log_skip "Node.js sudah terinstall (${NODE_VER} >= v18)"
    SUMMARY_SKIPPED+=("Node.js ${NODE_VER}")
    NODE_INSTALLED=true
  else
    log_warn "Node.js versi lama terdeteksi (${NODE_VER} < v18), mengupgrade ke Node.js 20 LTS..."
  fi
fi

if [[ "${NODE_INSTALLED}" == "false" ]]; then
  log_info "Menginstall Node.js 20 LTS dari NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
  log_ok "Node.js berhasil diinstall ($(node -v), npm $(npm -v))"
  SUMMARY_INSTALLED+=("Node.js $(node -v)")
fi

# ===========================================
# Step 4: MariaDB Server & Low-RAM Tuning
# ===========================================
log_step "Step 4/10: MariaDB Server"

if command -v mariadbd >/dev/null 2>&1 || command -v mysqld >/dev/null 2>&1 || dpkg -s mariadb-server >/dev/null 2>&1; then
  log_skip "MariaDB/MySQL server sudah terinstall"
  SUMMARY_SKIPPED+=("MariaDB Server")
else
  apt_update_once
  log_info "Menginstall MariaDB server & client..."
  DEBIAN_FRONTEND=noninteractive apt-get install -y mariadb-server mariadb-client
  log_ok "MariaDB server berhasil diinstall"
  SUMMARY_INSTALLED+=("MariaDB Server")
fi

# Ensure MariaDB/MySQL service is running
if systemctl list-unit-files mariadb.service >/dev/null 2>&1; then
  systemctl enable --now mariadb >/dev/null 2>&1 || true
  DB_SERVICE="mariadb"
elif systemctl list-unit-files mysql.service >/dev/null 2>&1; then
  systemctl enable --now mysql >/dev/null 2>&1 || true
  DB_SERVICE="mysql"
else
  DB_SERVICE="mariadb"
fi

# Apply low-RAM MariaDB tuning once for VPS < 2GB
LOWRAM_CNF="/etc/mysql/mariadb.conf.d/99-af-komik-lowram.cnf"
if [[ -f "${LOWRAM_CNF}" ]]; then
  log_skip "Konfigurasi MariaDB low-RAM sudah ada (${LOWRAM_CNF})"
elif [[ -d /etc/mysql/mariadb.conf.d ]] && (( TOTAL_RAM_MB < 2048 )); then
  cat > "${LOWRAM_CNF}" <<'EOF'
[mysqld]
bind-address = 127.0.0.1
character-set-server = utf8mb4
collation-server = utf8mb4_unicode_ci
innodb_buffer_pool_size = 128M
innodb_log_file_size = 32M
max_connections = 35
performance_schema = OFF
EOF
  systemctl restart "${DB_SERVICE}" || log_warn "Gagal restart ${DB_SERVICE} setelah tuning"
  log_ok "Tuning low-RAM MariaDB diterapkan (${LOWRAM_CNF})"
fi

# Determine SQL client binary
if command -v mariadb >/dev/null 2>&1; then
  SQL_CLI="mariadb"
elif command -v mysql >/dev/null 2>&1; then
  SQL_CLI="mysql"
else
  log_err "Client MariaDB/MySQL tidak ditemukan."
  exit 1
fi

# Bootstrap DB & app user only when .env doesn't exist yet (never alter existing DB credentials)
GENERATED_DB_PASS=false
if [[ -f "${APP_DIR}/.env" ]]; then
  log_skip "File .env sudah ada — bootstrap user/database MariaDB dilewati agar kredensial lama aman"
  SUMMARY_SKIPPED+=("MariaDB DB/User bootstrap")
else
  if [[ -z "${DB_PASS}" ]]; then
    DB_PASS="$(generate_safe_password)"
    GENERATED_DB_PASS=true
  fi
  if [[ "${DB_PASS}" == *"'"* ]]; then
    log_err "Password MariaDB tidak boleh mengandung tanda petik tunggal (')."
    exit 1
  fi

  log_info "Menyiapkan database '${DB_NAME}' (utf8mb4) dan user '${DB_USER}'..."
  if "${SQL_CLI}" -u root <<EOF
DELETE FROM mysql.user WHERE User='';
DELETE FROM mysql.user WHERE User='root' AND Host NOT IN ('localhost', '127.0.0.1', '::1');
DROP DATABASE IF EXISTS test;
DELETE FROM mysql.db WHERE Db='test' OR Db='test\\_%';
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS '${DB_USER}'@'localhost' IDENTIFIED BY '${DB_PASS}';
CREATE USER IF NOT EXISTS '${DB_USER}'@'127.0.0.1' IDENTIFIED BY '${DB_PASS}';
GRANT ALL PRIVILEGES ON \`${DB_NAME}\`.* TO '${DB_USER}'@'localhost';
GRANT ALL PRIVILEGES ON \`${DB_NAME}\`.* TO '${DB_USER}'@'127.0.0.1';
FLUSH PRIVILEGES;
EOF
  then
    log_ok "Database '${DB_NAME}' dan user '${DB_USER}' siap digunakan"
    SUMMARY_INSTALLED+=("MariaDB DB '${DB_NAME}' & user '${DB_USER}'")
  else
    log_warn "Tidak bisa login root MariaDB tanpa password. Buat DB/user secara manual lalu sesuaikan .env."
    SUMMARY_WARNINGS+=("Bootstrap MariaDB perlu dilakukan manual (root MariaDB memerlukan password).")
  fi
fi

# ===========================================
# Step 5: PM2 Process Manager
# ===========================================
log_step "Step 5/10: PM2"

if [[ "${SKIP_PM2}" == "true" ]]; then
  log_skip "PM2 dilewati (--skip-pm2)"
  SUMMARY_SKIPPED+=("PM2 (--skip-pm2)")
elif command -v pm2 >/dev/null 2>&1; then
  PM2_VER="$(pm2 -v 2>/dev/null || echo 'unknown')"
  log_skip "PM2 sudah terinstall (v${PM2_VER})"
  SUMMARY_SKIPPED+=("PM2 v${PM2_VER}")
else
  log_info "Menginstall PM2 secara global..."
  npm install -g pm2
  log_ok "PM2 berhasil diinstall (v$(pm2 -v))"
  SUMMARY_INSTALLED+=("PM2 v$(pm2 -v)")
fi

# ===========================================
# Step 6: Caddy Reverse Proxy
# ===========================================
log_step "Step 6/10: Caddy Web Server"

if [[ "${SKIP_CADDY}" == "true" ]]; then
  log_skip "Caddy dilewati (--skip-caddy)"
  SUMMARY_SKIPPED+=("Caddy (--skip-caddy)")
else
  if command -v caddy >/dev/null 2>&1; then
    CADDY_VER="$(caddy version 2>/dev/null | head -n 1 || echo 'installed')"
    log_skip "Caddy sudah terinstall (${CADDY_VER})"
    SUMMARY_SKIPPED+=("Caddy (${CADDY_VER})")
  else
    log_info "Menambahkan repository resmi Caddy dan menginstall Caddy..."
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
    chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -y
    DEBIAN_FRONTEND=noninteractive apt-get install -y caddy
    log_ok "Caddy berhasil diinstall ($(caddy version | head -n 1))"
    SUMMARY_INSTALLED+=("Caddy")
  fi

  systemctl enable --now caddy >/dev/null 2>&1 || true

  if [[ "${SKIP_CADDY_CONFIG}" == "true" ]]; then
    log_skip "Konfigurasi Caddyfile dilewati (--skip-caddy-config)"
  elif [[ -n "${CADDY_DOMAIN}" ]]; then
    mkdir -p /etc/caddy/conf.d
    SITE_CONF="/etc/caddy/conf.d/af-komik.caddy"
    cat > "${SITE_CONF}" <<EOF
${CADDY_DOMAIN} {
  encode zstd gzip
  reverse_proxy 127.0.0.1:${APP_PORT} {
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
    mkdir -p /var/log/caddy
    chown caddy:caddy /var/log/caddy 2>/dev/null || true

    MAIN_CADDYFILE="/etc/caddy/Caddyfile"
    if [[ ! -f "${MAIN_CADDYFILE}" ]]; then
      echo "import /etc/caddy/conf.d/*.caddy" > "${MAIN_CADDYFILE}"
    elif ! grep -q '/etc/caddy/conf.d/\*.caddy' "${MAIN_CADDYFILE}"; then
      printf '\nimport /etc/caddy/conf.d/*.caddy\n' >> "${MAIN_CADDYFILE}"
    fi

    if caddy validate --config "${MAIN_CADDYFILE}" >/dev/null 2>&1; then
      systemctl reload caddy
      log_ok "Caddy dikonfigurasi untuk domain '${CADDY_DOMAIN}' -> 127.0.0.1:${APP_PORT}"
      SUMMARY_INSTALLED+=("Caddy site (${CADDY_DOMAIN})")
    else
      log_warn "Validasi Caddyfile gagal. Periksa manual: caddy validate --config ${MAIN_CADDYFILE}"
      SUMMARY_WARNINGS+=("Validasi Caddyfile gagal; periksa /etc/caddy/conf.d/af-komik.caddy")
    fi
  else
    log_skip "Domain Caddy kosong — konfigurasi Caddyfile dapat diatur nanti"
  fi
fi

# ===========================================
# Step 7: App & Scraper Dependencies
# ===========================================
log_step "Step 7/10: Instalasi Dependencies Aplikasi & Scraper"

mkdir -p "${APP_DIR}/logs" "${APP_DIR}/scraper/logs"
chown -R "${APP_USER}:${APP_USER}" "${APP_DIR}/logs" "${APP_DIR}/scraper/logs" 2>/dev/null || true

if [[ -f "${APP_DIR}/package-lock.json" ]]; then
  log_info "Menjalankan npm ci --omit=dev (root app)..."
  run_as_app_user "npm ci --omit=dev"
else
  log_info "Menjalankan npm install --omit=dev (root app)..."
  run_as_app_user "npm install --omit=dev"
fi
log_ok "Dependencies aplikasi utama terinstall"

if [[ -f "${APP_DIR}/scraper/package-lock.json" ]]; then
  log_info "Menjalankan npm --prefix scraper ci --omit=dev..."
  run_as_app_user "npm --prefix scraper ci --omit=dev"
else
  log_info "Menjalankan npm --prefix scraper install --omit=dev..."
  run_as_app_user "npm --prefix scraper install --omit=dev"
fi
log_ok "Dependencies scraper mandiri terinstall"
SUMMARY_INSTALLED+=("npm deps (root & scraper)")

# ===========================================
# Step 8: Environment File (.env)
# ===========================================
log_step "Step 8/10: Konfigurasi .env"

if [[ -f "${APP_DIR}/.env" ]]; then
  log_skip "File .env sudah ada — konfigurasi lama dipertahankan"
  SUMMARY_SKIPPED+=(".env (sudah ada)")
else
  if [[ ! -f "${APP_DIR}/.env.example" ]]; then
    log_err "File .env.example tidak ditemukan di ${APP_DIR}"
    exit 1
  fi

  cp "${APP_DIR}/.env.example" "${APP_DIR}/.env"
  SESSION_SECRET_VAL="$(generate_secret_hex)"
  COOKIE_SECURE_VAL="false"
  if [[ -n "${CADDY_DOMAIN}" ]]; then
    COOKIE_SECURE_VAL="true"
  fi

  FINAL_MONGO_URI="${MONGODB_URI_INPUT:-mongodb+srv://your_username:your_password@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority}"

  # Safe key=value updater in Node.js (handles &, /, +, @, = in URIs and secrets)
  node -e '
    const fs = require("fs");
    const envPath = process.argv[1];
    const updates = JSON.parse(process.argv[2]);
    let lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
    const seen = new Set();
    lines = lines.map((line) => {
      for (const [k, v] of Object.entries(updates)) {
        if (line.startsWith(k + "=")) {
          seen.add(k);
          return k + "=" + v;
        }
      }
      return line;
    });
    for (const [k, v] of Object.entries(updates)) {
      if (!seen.has(k)) lines.push(k + "=" + v);
    }
    fs.writeFileSync(envPath, lines.join("\n").replace(/\n+$/, "\n"), "utf8");
  ' "${APP_DIR}/.env" "$(node -e 'console.log(JSON.stringify({
    NODE_ENV: "production",
    PORT: process.argv[1],
    MONGODB_URI: process.argv[2],
    MONGODB_DBNAME: process.argv[3],
    MYSQL_HOST: "127.0.0.1",
    MYSQL_PORT: "3306",
    MYSQL_USER: process.argv[4],
    MYSQL_PASSWORD: process.argv[5],
    MYSQL_DATABASE: process.argv[6],
    SESSION_SECRET: process.argv[7],
    COOKIE_SECURE: process.argv[8],
    LOG_LEVEL: "info",
    SHINIGAMI_BASE_URL: process.argv[9],
    SCRAPER_MAX_BRANCHES: "5",
    SCRAPER_DEFAULT_BRANCHES: "2",
    SCRAPER_DB_POOL_LIMIT: "8"
  }))' "${APP_PORT}" "${FINAL_MONGO_URI}" "${MONGODB_DBNAME_INPUT}" "${DB_USER}" "${DB_PASS}" "${DB_NAME}" "${SESSION_SECRET_VAL}" "${COOKIE_SECURE_VAL}" "${SHINIGAMI_BASE_URL_INPUT}")"

  chown "${APP_USER}:${APP_USER}" "${APP_DIR}/.env" 2>/dev/null || true
  chmod 600 "${APP_DIR}/.env"
  log_ok "File .env berhasil dibuat dengan permission 600"
  SUMMARY_INSTALLED+=("Generated .env (chmod 600)")
fi

CURRENT_MONGO_URI="$(read_env_value MONGODB_URI)"

# ===========================================
# Step 9: Database Migrations
# ===========================================
log_step "Step 9/10: Migrasi Database"

if [[ "${SKIP_MIGRATE}" == "true" ]]; then
  log_skip "Migrasi dilewati (--skip-migrate)"
  SUMMARY_SKIPPED+=("Migrations (--skip-migrate)")
else
  log_info "Menjalankan migrasi MySQL/MariaDB (npm run migrate)..."
  if run_as_app_user "npm run migrate"; then
    log_ok "Migrasi MariaDB berhasil"
    SUMMARY_INSTALLED+=("MariaDB migrations")
  else
    log_warn "Migrasi MariaDB gagal. Periksa kredensial MYSQL_* di .env lalu jalankan: npm run migrate"
    SUMMARY_WARNINGS+=("Migrasi MariaDB gagal; jalankan manual: npm run migrate")
  fi

  if is_placeholder_mongo_uri "${CURRENT_MONGO_URI}"; then
    log_warn "MONGODB_URI di .env belum diisi. Sync index Atlas dilewati."
    log_info "Setelah mengisi MONGODB_URI & whitelist IP ${PUBLIC_IP} di Atlas, jalankan: npm run migrate:mongo"
    SUMMARY_WARNINGS+=("Isi MONGODB_URI di .env & whitelist IP ${PUBLIC_IP} di MongoDB Atlas, lalu jalankan npm run migrate:mongo")
  else
    log_info "Menjalankan sync index MongoDB Atlas (npm run migrate:mongo)..."
    if run_as_app_user "npm run migrate:mongo"; then
      log_ok "Sync index MongoDB Atlas berhasil"
      SUMMARY_INSTALLED+=("MongoDB Atlas index sync")
    else
      log_warn "Gagal sync index MongoDB Atlas (pastikan IP ${PUBLIC_IP} sudah di-whitelist di Atlas Network Access)."
      SUMMARY_WARNINGS+=("Jalankan manual setelah whitelist IP ${PUBLIC_IP}: npm run migrate:mongo")
    fi
  fi
fi

# ===========================================
# Step 10: PM2 Startup & Firewall
# ===========================================
log_step "Step 10/10: Menjalankan Aplikasi (PM2) & Firewall"

APP_STARTED=false
if [[ "${SKIP_PM2}" == "true" ]]; then
  log_skip "Start PM2 dilewati (--skip-pm2)"
elif is_placeholder_mongo_uri "${CURRENT_MONGO_URI}"; then
  log_warn "PM2 auto-start dilewati karena MONGODB_URI masih placeholder (mencegah restart loop)."
  SUMMARY_WARNINGS+=("Jalankan aplikasi setelah isi .env: pm2 start ecosystem.config.js --env production && pm2 save")
else
  log_info "Menjalankan/me-reload aplikasi dengan PM2..."
  run_as_app_user "pm2 startOrReload ecosystem.config.js --env production --update-env && pm2 save"
  APP_STARTED=true

  if [[ -f "/etc/systemd/system/pm2-${APP_USER}.service" ]]; then
    log_skip "PM2 systemd startup sudah terkonfigurasi"
  else
    env PATH="${PATH}" pm2 startup systemd -u "${APP_USER}" --hp "${APP_HOME}" >/dev/null 2>&1 || \
      log_warn "Jalankan manual untuk auto-boot PM2: pm2 startup"
  fi
  log_ok "Aplikasi berjalan di PM2 (af-komik-v2)"
fi

if [[ "${SKIP_UFW}" == "false" ]] && command -v ufw >/dev/null 2>&1; then
  if ufw status 2>/dev/null | grep -qi 'Status: active'; then
    ufw allow OpenSSH >/dev/null 2>&1 || true
    if [[ "${SKIP_CADDY}" == "true" ]]; then
      ufw allow "${APP_PORT}/tcp" >/dev/null 2>&1 || true
      log_ok "UFW aktif: port ${APP_PORT}/tcp dibuka (3306 MariaDB tetap tertutup)"
    else
      ufw allow 80/tcp >/dev/null 2>&1 || true
      ufw allow 443/tcp >/dev/null 2>&1 || true
      log_ok "UFW aktif: port 80/tcp & 443/tcp dibuka (3306 MariaDB tetap tertutup)"
    fi
  else
    log_skip "UFW tidak aktif — aturan firewall tidak diubah"
  fi
fi

if [[ "${APP_STARTED}" == "true" ]]; then
  sleep 3
  if curl -fsS --max-time 5 "http://127.0.0.1:${APP_PORT}/api/health" >/dev/null 2>&1; then
    log_ok "Health check OK: http://127.0.0.1:${APP_PORT}/api/health"
  else
    log_warn "Health check belum merespons. Cek log: pm2 logs af-komik-v2"
  fi
fi

# ===========================================
# Summary
# ===========================================
log_step "Ringkasan Setup AF-Komik V2"
if [[ ${#SUMMARY_INSTALLED[@]} -gt 0 ]]; then
  log_ok "Dipasang/dikonfigurasi:"
  for item in "${SUMMARY_INSTALLED[@]}"; do
    printf "   + %s\n" "${item}"
  done
fi

if [[ ${#SUMMARY_SKIPPED[@]} -gt 0 ]]; then
  log_skip "Dilewati (sudah ada / opsi skip):"
  for item in "${SUMMARY_SKIPPED[@]}"; do
    printf "   - %s\n" "${item}"
  done
fi

if [[ ${#SUMMARY_WARNINGS[@]} -gt 0 ]]; then
  log_warn "Tindak lanjut yang diperlukan:"
  for item in "${SUMMARY_WARNINGS[@]}"; do
    printf "   ! %s\n" "${item}"
  done
fi

echo ""
log_info "Whitelist IP VPS ini di MongoDB Atlas -> Network Access: ${PUBLIC_IP}"
if [[ "${GENERATED_DB_PASS}" == "true" ]]; then
  log_info "Kredensial MariaDB telah disimpan aman di ${APP_DIR}/.env (chmod 600)."
fi
if [[ -n "${CADDY_DOMAIN}" ]]; then
  log_info "URL Aplikasi : https://${CADDY_DOMAIN}"
else
  log_info "URL Lokal    : http://127.0.0.1:${APP_PORT}"
fi
log_info "Perintah PM2 : pm2 status | pm2 logs af-komik-v2 | pm2 restart af-komik-v2"
log_info "Perintah DB  : npm run migrate:status | npm run migrate:mongo"
