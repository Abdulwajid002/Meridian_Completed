#!/usr/bin/env bash
#
# Meridian — one-time server preparation for Ubuntu 24.04 LTS on EC2.
#
#   curl -fsSL <raw-url>/deploy/setup-server.sh | bash
#   — or —
#   bash deploy/setup-server.sh
#
# This installs runtimes and system packages only. It does NOT clone the
# repo, write any .env, or start anything: those steps need decisions that
# a script should not make for you, and a half-configured service that is
# already running is harder to debug than one that has not started.
#
# Safe to re-run.

set -euo pipefail

say() { printf '\n\033[1;32m==>\033[0m %s\n' "$1"; }
warn() { printf '\n\033[1;33m!!\033[0m %s\n' "$1"; }

if [[ $EUID -eq 0 ]]; then
  warn "Run this as the ubuntu user, not root. It uses sudo where it needs to."
  exit 1
fi

# ── Swap ────────────────────────────────────────────────────────────────
# A t3.small has 2 GB. Python holds spaCy and scikit-learn in memory, and
# Chrome spikes by several hundred megabytes while a form is being filled.
# Without swap the kernel's OOM killer picks a process — usually
# PostgreSQL, because it has the largest resident set — and the whole app
# fails in a way that looks nothing like "out of memory".
if ! sudo swapon --show | grep -q /swapfile; then
  say "Creating a 2 GB swap file"
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile
  sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  # Prefer RAM; use swap as a safety net rather than routinely.
  echo 'vm.swappiness=10' | sudo tee /etc/sysctl.d/99-swappiness.conf >/dev/null
  sudo sysctl -p /etc/sysctl.d/99-swappiness.conf >/dev/null
else
  say "Swap already present — skipping"
fi

say "Updating package lists"
sudo apt-get update -qq

say "Installing build tools, PostgreSQL 16, Nginx"
sudo apt-get install -y -qq \
  build-essential curl git unzip ca-certificates gnupg \
  postgresql postgresql-contrib \
  nginx \
  python3 python3-venv python3-dev python3-pip

# ── Node 20 ─────────────────────────────────────────────────────────────
if ! command -v node >/dev/null || [[ "$(node -v | cut -c2-3)" -lt 20 ]]; then
  say "Installing Node.js 20"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y -qq nodejs
else
  say "Node $(node -v) already installed — skipping"
fi

say "Installing pm2"
sudo npm install -g pm2 --silent

# ── Chrome ──────────────────────────────────────────────────────────────
# Needed by Auto-Apply and by whatsapp-web.js. Installing Google Chrome
# from Google's own repository is more reliable than letting Puppeteer
# download its own build: the apt package pulls in every shared library it
# needs, which is exactly what a headless server is missing.
if ! command -v google-chrome >/dev/null; then
  say "Installing Google Chrome and its libraries"
  curl -fsSL https://dl.google.com/linux/linux_signing_key.pub \
    | sudo gpg --dearmor -o /usr/share/keyrings/google-chrome.gpg
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/google-chrome.gpg] http://dl.google.com/linux/chrome/deb/ stable main" \
    | sudo tee /etc/apt/sources.list.d/google-chrome.list >/dev/null
  sudo apt-get update -qq
  sudo apt-get install -y -qq google-chrome-stable
else
  say "Chrome already installed — skipping"
fi

say "Installing certbot"
sudo apt-get install -y -qq certbot python3-certbot-nginx

mkdir -p "$HOME/logs"

say "Done. Installed versions:"
printf '  node      %s\n' "$(node -v)"
printf '  npm       %s\n' "$(npm -v)"
printf '  python    %s\n' "$(python3 --version | cut -d' ' -f2)"
printf '  postgres  %s\n' "$(psql --version | awk '{print $3}')"
printf '  nginx     %s\n' "$(nginx -v 2>&1 | cut -d/ -f2)"
printf '  chrome    %s\n' "$(google-chrome --version | awk '{print $3}')"
printf '  free RAM  %s\n' "$(free -h | awk '/^Mem:/{print $7}')"

cat <<'NEXT'

Next, in order:
  1. git clone your repository to ~/meridian
  2. createdb and set the postgres password          (DEPLOY.md step 5)
  3. write both .env files                           (DEPLOY.md step 6)
  4. npm install, migrate, build                     (DEPLOY.md step 7)
  5. pm2 start deploy/ecosystem.config.cjs           (DEPLOY.md step 8)
  6. nginx site + certbot                            (DEPLOY.md steps 9-11)
NEXT
